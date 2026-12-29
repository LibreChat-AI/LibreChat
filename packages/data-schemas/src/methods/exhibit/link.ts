import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import type { Model, QueryFilter } from 'mongoose';
import type {
  SaveArtifactLinkFailure,
  SaveArtifactLinkInput,
  IArtifactVersion,
  LeanArtifactLink,
  ArtifactResult,
  IArtifactLink,
} from '~/types/exhibit';
import type { ExhibitReadMethods } from './read';
import type { IUser } from '~/types/user';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '~/methods/channelIndexes';
import { isTenantIsolationStrict } from '~/tenant/policy';
import { runAsSystem } from '~/config/tenantContext';

/** Letters that fit in an address, about 190 random bits. Nothing else keeps strangers out. */
const LINK_ID_LENGTH = 32;
/**
 * How long a version stays held without a link that names it. A link is written a moment after its
 * version is held, so this only has to be longer than that moment. Fixed for the reason the other
 * times of the store are: one server relies on what another one has written.
 */
export const LINK_HOLD_MS: number = 10 * 60 * 1000;

/** A link and the tenant that everything else about it has to be read in. */
export interface FoundArtifactLink {
  tenantId?: string;
  link: LeanArtifactLink;
}

/** What tells whether a link opens anything: who it rests on, and when it ends. */
export type ArtifactLinkBasis = Pick<
  LeanArtifactLink,
  'artifactId' | 'expiresAt' | 'endChosenAt' | 'publishedBy' | 'tenantId'
>;

/** What the rights of a person follow from. */
export type LinkPublisher = Pick<
  IUser,
  '_id' | 'role' | 'tenantId' | 'idOnTheSource' | 'agentTriggerDeletionStartedAt'
>;

export interface ExhibitLinkMethods {
  /**
   * The only read across tenants: whoever opens a link has no session, so its id has to say which
   * tenant it belongs to. Without one it answers nothing where tenants are isolated strictly. It
   * says nothing about whether the artifact may be shown.
   */
  findArtifactLinkTenant: (linkId: string) => Promise<FoundArtifactLink | null>;
  /** The link of an artifact, unless it has ended. */
  getArtifactLink: (artifactId: string) => Promise<LeanArtifactLink | null>;
  /** The links of these artifacts, without their secret ids and without those that have ended. */
  listArtifactLinks: (artifactIds: string[]) => Promise<ArtifactLinkBasis[]>;
  /** The people that links rest on, in one read. Whoever is gone is left out. */
  listLinkPublishers: (ids: string[]) => Promise<LinkPublisher[]>;
  /** Makes the link, or changes the one that the person has seen. */
  saveArtifactLink: (
    input: SaveArtifactLinkInput,
  ) => Promise<ArtifactResult<LeanArtifactLink, SaveArtifactLinkFailure>>;
  /** Ends whatever link there is, also one made a moment ago. Returns whether there was one. */
  withdrawArtifactLink: (artifactId: string) => Promise<boolean>;
}

const isDuplicate = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

/** An ended link stays until the database removes it, which can take a minute or longer. */
const active = (): QueryFilter<IArtifactLink> => ({ expiresAt: { $not: { $lte: new Date() } } });

/**
 * Lets go of versions whose link is gone or names another one, so that they can be pruned. Runs
 * when versions are pruned; until then a version that was once linked is merely kept longer.
 */
export async function releaseLinked(
  mongoose: typeof import('mongoose'),
  artifactId: string,
): Promise<void> {
  const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
  const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
  /** Before the link is read: a version held later than this may belong to a link not yet there. */
  const settled = new Date(Date.now() - LINK_HOLD_MS);
  const link = await ArtifactLink.findOne({
    ...tenantPartitionFilter('releaseLinked'),
    ...active(),
    artifactId,
  })
    .select('version')
    .lean<Pick<IArtifactLink, 'version'>>();
  await ArtifactVersion.updateMany(
    {
      artifactId,
      linkedAt: { $lte: settled },
      ...(link?.version !== undefined && { number: { $ne: link.version } }),
    },
    { $unset: { linkedAt: 1 } },
  );
}

export function createExhibitLinkMethods(
  mongoose: typeof import('mongoose'),
  reads: Pick<ExhibitReadMethods, 'getArtifactSnapshot'>,
): ExhibitLinkMethods {
  /** Without the unique index, two people could make a link each, and only one would be shown. */
  const ensureIndexes = createChannelIndexGate(() => [mongoose.models.ArtifactLink]);

  async function findArtifactLinkTenant(linkId: string): Promise<FoundArtifactLink | null> {
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    const link = await runAsSystem(async () =>
      ArtifactLink.findOne({ ...active(), linkId }).lean<LeanArtifactLink>(),
    );
    if (!link) {
      return null;
    }
    if (link.tenantId) {
      return { tenantId: link.tenantId, link };
    }
    return isTenantIsolationStrict() ? null : { link };
  }

  async function getArtifactLink(artifactId: string): Promise<LeanArtifactLink | null> {
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    return ArtifactLink.findOne({
      ...tenantPartitionFilter('getArtifactLink'),
      ...active(),
      artifactId,
    }).lean<LeanArtifactLink>();
  }

  async function listArtifactLinks(artifactIds: string[]): Promise<ArtifactLinkBasis[]> {
    if (artifactIds.length === 0) {
      return [];
    }
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    return ArtifactLink.find({
      ...tenantPartitionFilter('listArtifactLinks'),
      ...active(),
      artifactId: { $in: artifactIds },
    })
      .read('primary')
      .select('artifactId expiresAt endChosenAt publishedBy tenantId -_id')
      .lean<ArtifactLinkBasis[]>();
  }

  async function listLinkPublishers(ids: string[]): Promise<LinkPublisher[]> {
    if (ids.length === 0) {
      return [];
    }
    const User: Model<IUser> = mongoose.models.User;
    /** The deletion mark is left out of a user unless it is asked for. */
    return User.find({ _id: { $in: ids } })
      .select('role tenantId idOnTheSource +agentTriggerDeletionStartedAt')
      .lean<LinkPublisher[]>();
  }

  /** Keeps a version from being pruned. False if it is gone. */
  async function hold(artifactId: string, number: number): Promise<boolean> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    if (!(await reads.getArtifactSnapshot(artifactId, number))) {
      return false;
    }
    const held = await ArtifactVersion.updateOne(
      { artifactId, number },
      { $set: { linkedAt: new Date() } },
    );
    return held.matchedCount > 0;
  }

  async function create(
    input: Pick<SaveArtifactLinkInput, 'artifactId' | 'version' | 'expiresAt' | 'publishedBy'>,
  ): Promise<LeanArtifactLink | null> {
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    const { artifactId, version, expiresAt } = input;
    await ArtifactLink.deleteOne({
      ...tenantPartitionFilter('saveArtifactLink'),
      artifactId,
      expiresAt: { $lte: new Date() },
    });
    try {
      const row = await ArtifactLink.create({
        version,
        artifactId,
        expiresAt: expiresAt ?? undefined,
        endChosenAt: new Date(),
        linkId: nanoid(LINK_ID_LENGTH),
        publishedBy: new Types.ObjectId(input.publishedBy),
      });
      return row.toObject();
    } catch (error) {
      if (isDuplicate(error)) {
        return null;
      }
      throw error;
    }
  }

  async function change(
    { artifactId, version, expiresAt, publishedBy, replace }: SaveArtifactLinkInput,
    { linkId, revision }: Pick<IArtifactLink, 'linkId' | 'revision'>,
  ): Promise<LeanArtifactLink | null> {
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    return ArtifactLink.findOneAndUpdate(
      {
        ...tenantPartitionFilter('saveArtifactLink'),
        ...active(),
        artifactId,
        linkId,
        revision,
      },
      {
        $set: {
          publishedBy: new Types.ObjectId(publishedBy),
          ...(replace && { linkId: nanoid(LINK_ID_LENGTH) }),
          ...(version !== undefined && { version }),
          ...(expiresAt && { expiresAt }),
          ...(expiresAt !== undefined && { endChosenAt: new Date() }),
        },
        $unset: {
          ...(version === undefined && { version: 1 }),
          ...(expiresAt === null && { expiresAt: 1 }),
        },
        $inc: { revision: 1 },
      },
      { returnDocument: 'after' },
    ).lean<LeanArtifactLink>();
  }

  async function saveArtifactLink(
    input: SaveArtifactLinkInput,
  ): Promise<ArtifactResult<LeanArtifactLink, SaveArtifactLinkFailure>> {
    await ensureIndexes();
    const { artifactId, version, seen } = input;
    if (version !== undefined && !(await hold(artifactId, version))) {
      return { ok: false, error: { code: 'version_not_found' } };
    }
    const saved = await (seen ? change(input, seen) : create(input));
    return saved
      ? { ok: true, value: saved }
      : { ok: false, error: { code: 'link_conflict', current: await getArtifactLink(artifactId) } };
  }

  async function withdrawArtifactLink(artifactId: string): Promise<boolean> {
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    const { deletedCount } = await ArtifactLink.deleteOne({
      ...tenantPartitionFilter('withdrawArtifactLink'),
      artifactId,
    });
    return deletedCount > 0;
  }

  return {
    getArtifactLink,
    saveArtifactLink,
    listArtifactLinks,
    listLinkPublishers,
    withdrawArtifactLink,
    findArtifactLinkTenant,
  };
}
