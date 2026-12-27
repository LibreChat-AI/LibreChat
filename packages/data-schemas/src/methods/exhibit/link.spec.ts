import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
  IArtifactLink,
  ArtifactLimits,
  ArtifactResult,
  IArtifactVersion,
  LeanArtifactLink,
  ArtifactSnapshot,
  SaveArtifactLinkInput,
} from '~/types/exhibit';
import { createAclEntryMethods } from '~/methods/aclEntry';
import { resetTenantStrictCache } from '~/tenant/policy';
import { tenantStorage } from '~/config/tenantContext';
import { createExhibitMethods } from './index';
import { createModels } from '~/models';
import logger from '~/config/winston';
import { LINK_HOLD_MS } from './link';

const methods = createExhibitMethods(mongoose, createAclEntryMethods(mongoose));
const limits: ArtifactLimits = {
  fileSize: 1_000,
  versionSize: 10_000,
  files: 10,
  versions: 2,
  labelled: 5,
  uploads: 2,
};
const [owner, colleague] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
const DAY_MS = 86_400_000;

let server: MongoMemoryServer;
let Link: mongoose.Model<IArtifactLink>;
let Version: mongoose.Model<IArtifactVersion>;

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  const models = createModels(mongoose);
  Link = models.ArtifactLink;
  Version = models.ArtifactVersion;
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  delete process.env.TENANT_ISOLATION_STRICT;
  resetTenantStrictCache();
  await mongoose.connection.db?.collection('artifactlinks').deleteMany({});
});

function unwrap<T>(result: ArtifactResult<T, { code: string }>): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${result.error.code}`);
  }
  return result.value;
}

const files = (content: string) => [{ path: 'index.html', content }];
const create = async (): Promise<ArtifactSnapshot> =>
  unwrap(
    await methods.createArtifact(
      { author: owner, title: 'Report', kind: 'html', files: files('1') },
      limits,
    ),
  );
const publish = async (artifactId: string, baseVersion: number): Promise<void> => {
  const input = { artifactId, baseVersion, user: owner, files: files(`${baseVersion + 1}`) };
  unwrap(await methods.publishArtifact(input, limits));
};
const save = (input: Partial<SaveArtifactLinkInput> & { artifactId: string }) =>
  methods.saveArtifactLink({ seen: null, publishedBy: owner, ...input });
const numbers = async (artifactId: string): Promise<number[]> =>
  (await Version.find({ artifactId }).sort({ number: 1 }).lean()).map(({ number }) => number);
const within = async <T>(tenantId: string, run: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, run);

describe('one link for each artifact', () => {
  it('is made, changed, replaced and withdrawn', async () => {
    const { artifactId } = (await create()).artifact;
    expect(await methods.getArtifactLink(artifactId)).toBeNull();
    const expiresAt = new Date(Date.now() + DAY_MS);
    const made = unwrap(await save({ artifactId, version: 1, expiresAt }));
    expect(made).toMatchObject({ artifactId, version: 1, expiresAt, revision: 1 });
    expect(made.linkId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await methods.getArtifactLink(artifactId)).toMatchObject({ linkId: made.linkId });

    const kept = unwrap(await save({ artifactId, seen: made, version: 1 }));
    expect(kept).toMatchObject({ linkId: made.linkId, version: 1, expiresAt, revision: 2 });
    /** Always the newest version, with no end. */
    const changed = unwrap(
      await save({ artifactId, seen: kept, expiresAt: null, publishedBy: colleague }),
    );
    expect(changed).toMatchObject({ linkId: made.linkId, revision: 3, publishedBy: colleague });
    expect(changed).not.toHaveProperty('version');
    expect(changed).not.toHaveProperty('expiresAt');

    const replaced = unwrap(await save({ artifactId, seen: changed, version: 1, replace: true }));
    expect(replaced).toMatchObject({ version: 1, revision: 4, publishedBy: owner });
    expect(replaced.linkId).not.toBe(made.linkId);
    expect(await methods.findArtifactLinkTenant(made.linkId)).toBeNull();
    expect(await methods.findArtifactLinkTenant(replaced.linkId)).toMatchObject({
      link: { artifactId },
    });

    expect(await methods.withdrawArtifactLink(artifactId)).toBe(true);
    expect(await methods.withdrawArtifactLink(artifactId)).toBe(false);
    expect(await methods.findArtifactLinkTenant(replaced.linkId)).toBeNull();
  });

  it('is made once when several servers make it at the same moment', async () => {
    const { artifactId } = (await create()).artifact;
    const results = await Promise.all(Array.from({ length: 5 }, () => save({ artifactId })));
    const [winner, ...others] = results.filter((result) => result.ok);
    expect(others).toEqual([]);
    expect(await Link.countDocuments({ artifactId })).toBe(1);
    const current = unwrap(winner);
    for (const result of results.filter((one) => one !== winner)) {
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'link_conflict', current: { linkId: current.linkId } },
      });
    }
  });

  it.each([true, undefined])(
    'lets one of two people win who change it at once (replace: %s), and that one is checked',
    async (replace) => {
      const { artifactId } = (await create()).artifact;
      const seen = unwrap(await save({ artifactId }));
      const people = [owner, colleague];
      const results = await Promise.all(
        people.map((publishedBy) =>
          save({ artifactId, seen, publishedBy, replace, version: replace ? undefined : 1 }),
        ),
      );
      const won = results.findIndex((result) => result.ok);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const current = await methods.getArtifactLink(artifactId);
      expect(current).toMatchObject({ publishedBy: people[won], revision: 2 });
      expect(results[1 - won]).toMatchObject({
        error: { code: 'link_conflict', current: { linkId: current?.linkId, revision: 2 } },
      });
    },
  );

  it('does not bring back a link that was withdrawn meanwhile', async () => {
    const { artifactId } = (await create()).artifact;
    const seen = unwrap(await save({ artifactId }));
    await methods.withdrawArtifactLink(artifactId);
    expect(await save({ artifactId, seen })).toEqual({
      ok: false,
      error: { code: 'link_conflict', current: null },
    });
    /** A new link starts at the same revision, so the id is compared as well. */
    const next = unwrap(await save({ artifactId }));
    expect(next.revision).toBe(seen.revision);
    expect(await save({ artifactId, seen })).toMatchObject({ error: { code: 'link_conflict' } });
  });

  it('has ended at its end, before the database removes the row', async () => {
    const { artifactId } = (await create()).artifact;
    const made = unwrap(await save({ artifactId, expiresAt: new Date(Date.now() + DAY_MS) }));
    await Link.updateOne({ artifactId }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    expect(await methods.getArtifactLink(artifactId)).toBeNull();
    expect(await methods.findArtifactLinkTenant(made.linkId)).toBeNull();
    expect(await save({ artifactId, seen: made })).toMatchObject({ error: { current: null } });
    const next = unwrap(await save({ artifactId }));
    expect(next.linkId).not.toBe(made.linkId);
    const indexes = await Link.collection.indexes();
    expect(indexes).toContainEqual(
      expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
    );
  });
});

describe('the version of a link', () => {
  const settle = (artifactId: string) =>
    Version.updateMany(
      { artifactId, linkedAt: { $exists: true } },
      { $set: { linkedAt: new Date(Date.now() - LINK_HOLD_MS - 1) } },
    );

  it('is kept while older versions are removed, and goes when the link names another', async () => {
    const { artifactId } = (await create()).artifact;
    const seen = unwrap(await save({ artifactId, version: 1 }));
    await settle(artifactId);
    for (const base of [1, 2, 3]) {
      await publish(artifactId, base);
    }
    expect(await numbers(artifactId)).toEqual([1, 3, 4]);
    unwrap(await save({ artifactId, seen, version: 4 }));
    await settle(artifactId);
    await publish(artifactId, 4);
    await publish(artifactId, 5);
    expect(await numbers(artifactId)).toEqual([4, 5, 6]);
  });

  it('is not removed between the moment it is held and the moment the link is there', async () => {
    const { artifactId } = (await create()).artifact;
    await Version.updateOne({ artifactId, number: 1 }, { $set: { linkedAt: new Date() } });
    await publish(artifactId, 1);
    await publish(artifactId, 2);
    expect(await numbers(artifactId)).toEqual([1, 2, 3]);
    await settle(artifactId);
    await publish(artifactId, 3);
    expect(await numbers(artifactId)).toEqual([3, 4]);
  });

  it('must exist', async () => {
    const { artifactId } = (await create()).artifact;
    for (const base of [1, 2]) {
      await publish(artifactId, base);
    }
    for (const version of [1, 9]) {
      expect(await save({ artifactId, version })).toEqual({
        ok: false,
        error: { code: 'version_not_found' },
      });
    }
    expect(await methods.getArtifactLink(artifactId)).toBeNull();
  });
});

describe('tenants', () => {
  const inTenants = async (): Promise<LeanArtifactLink[]> => {
    const links: LeanArtifactLink[] = [];
    for (const tenantId of ['a', 'b']) {
      const { artifactId } = await within(tenantId, async () => (await create()).artifact);
      links.push(await within(tenantId, async () => unwrap(await save({ artifactId }))));
    }
    return links;
  };

  it('are found from the id alone, and kept apart in everything else', async () => {
    const [first, second] = await inTenants();
    process.env.TENANT_ISOLATION_STRICT = 'true';
    resetTenantStrictCache();
    expect(await methods.findArtifactLinkTenant(first.linkId)).toMatchObject({ tenantId: 'a' });
    const found = await within('a', () => methods.findArtifactLinkTenant(second.linkId));
    expect(found).toMatchObject({ tenantId: 'b', link: { linkId: second.linkId } });
    expect(Object.keys(found ?? {}).sort()).toEqual(['link', 'tenantId']);

    const { artifactId } = second;
    await within('a', async () => {
      expect(await methods.getArtifactLink(artifactId)).toBeNull();
      expect(await methods.withdrawArtifactLink(artifactId)).toBe(false);
      expect(await save({ artifactId, seen: second })).toMatchObject({
        error: { code: 'link_conflict', current: null },
      });
    });
    expect(await within('b', () => methods.getArtifactLink(artifactId))).not.toBeNull();
    await expect(methods.getArtifactLink(artifactId)).rejects.toThrow('tenant');
  });

  it('are required where they are isolated strictly', async () => {
    const { artifactId } = (await create()).artifact;
    const { linkId } = unwrap(await save({ artifactId }));
    expect(await methods.findArtifactLinkTenant(linkId)).toMatchObject({ link: { linkId } });
    process.env.TENANT_ISOLATION_STRICT = 'true';
    resetTenantStrictCache();
    expect(await methods.findArtifactLinkTenant(linkId)).toBeNull();
  });

  it('lose only their own link with an artifact of the same id', async () => {
    const artifactId = 'same';
    for (const tenantId of ['a', 'b']) {
      await within(tenantId, async () => unwrap(await save({ artifactId })));
    }
    const { artifact } = await within('a', () => create());
    await methods.purgeArtifact({ ...artifact, artifactId, deletingAt: new Date() });
    expect(await within('a', () => methods.getArtifactLink(artifactId))).toBeNull();
    expect(await within('b', () => methods.getArtifactLink(artifactId))).not.toBeNull();
  });
});

describe('many links', () => {
  it('are those of the artifacts asked for, without what has ended', async () => {
    const ids = await Promise.all(
      [1, 2, 3, 4].map(async () => (await create()).artifact.artifactId),
    );
    const [lasting, ending, ended, unasked] = ids;
    const expiresAt = new Date(Date.now() + DAY_MS);
    unwrap(await save({ artifactId: lasting, expiresAt: null }));
    unwrap(await save({ artifactId: ending, expiresAt }));
    unwrap(await save({ artifactId: ended, expiresAt: new Date(Date.now() - 1) }));
    unwrap(await save({ artifactId: unasked }));
    const found = await methods.listArtifactLinks([lasting, ending, ended, 'none']);
    expect(new Map(found.map((end) => [end.artifactId, end.expiresAt]))).toEqual(
      new Map([
        [lasting, undefined],
        [ending, expiresAt],
      ]),
    );
    expect(JSON.stringify(found)).not.toContain('linkId');
    expect(await methods.listArtifactLinks([])).toEqual([]);
  });

  it('come with the people they rest on, who are read without anything else about them', async () => {
    const leaving = new Date();
    const made = await mongoose.models.User.create({
      name: 'Owner',
      email: 'owner@example.com',
      provider: 'local',
      agentTriggerDeletionStartedAt: leaving,
    });
    const gone = new mongoose.Types.ObjectId().toString();
    const people = await methods.listLinkPublishers([made._id.toString(), gone]);
    expect(people).toEqual([
      { _id: made._id, role: made.role, agentTriggerDeletionStartedAt: leaving },
    ]);
    expect(await methods.listLinkPublishers([])).toEqual([]);
  });

  it('are kept apart by tenant', async () => {
    const artifactId = 'same';
    await within('a', async () => unwrap(await save({ artifactId })));
    expect(await within('a', () => methods.listArtifactLinks([artifactId]))).toHaveLength(1);
    expect(await within('b', () => methods.listArtifactLinks([artifactId]))).toEqual([]);
  });
});

describe('removal', () => {
  it('takes the link with the artifact', async () => {
    const { artifact } = await create();
    const { linkId } = unwrap(await save({ artifactId: artifact.artifactId }));
    await methods.purgeArtifact({ ...artifact, deletingAt: new Date() });
    expect(await methods.findArtifactLinkTenant(linkId)).toBeNull();
  });

  it('takes the links that an account made, also to artifacts of others', async () => {
    const [mine, theirs] = [(await create()).artifact, (await create()).artifact];
    unwrap(await save({ artifactId: mine.artifactId, publishedBy: colleague }));
    unwrap(await save({ artifactId: theirs.artifactId }));
    await methods.deleteUserArtifacts(colleague.toString());
    expect(await methods.getArtifactLink(mine.artifactId)).toBeNull();
    expect(await methods.getArtifactLink(theirs.artifactId)).not.toBeNull();
  });
});
