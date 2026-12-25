import { NO_ARTIFACT_CALLS, tenantStorage } from '@librechat/data-schemas';
import type {
  AllMethods,
  ArtifactEmbed,
  ExhibitMethods,
  IUser,
  ServedArtifact,
  ServedArtifactKey,
} from '@librechat/data-schemas';
import type {
  ChatGrant,
  LinkGrant,
  ViewGrant,
  PersonGrant,
  ServedGrant,
  SlotTicket,
} from './token';
import type { OpenPublicLink, PublicArtifact } from '../public';
import type { OpenChatArtifact } from '../chat';
import type { ViewerDeps } from './viewer';
import { createRecent, createViewerAccess } from './viewer';
import { resolveStrictAppConfig } from '~/app/service';
import { embedSettingsOf } from '../embed/settings';
import { ANSWER_MS, createFindPublisher } from '../public';
import { isRead } from './content';

/**
 * How long an answer about access and the list of files are used again. A removed grant works for
 * that long at most, and a page with many files costs one lookup. Nothing breaks when another
 * replica does not have it.
 *
 * Not settings: that removed access ends soon is a promise to whoever shares an artifact, and a
 * longer time would break it. When the number of entries is reached, the oldest is looked up again.
 */
const RECENT = { maxAge: 30_000, maxCount: 500 };
/**
 * What a page shows inside itself needs two answers, about the page and about that. All places of a
 * page are opened together and share the first one. Added up, they are no older than any other.
 */
const PAGE = { maxAge: 5_000, maxCount: 500 };
const PLACE = { maxAge: RECENT.maxAge - PAGE.maxAge, maxCount: 500 };
/** For what an open page asks about itself, which has to hear of an end as soon as a link does. */
const OPEN = { maxAge: ANSWER_MS, maxCount: 1_000 };

export interface ServedVersionDeps extends Omit<ViewerDeps, 'db'> {
  db: ViewerDeps['db'] &
    Pick<ExhibitMethods, 'getServedArtifact'> &
    Pick<AllMethods, 'getArtifact' | 'getArtifactLink'>;
  /** Remembers its answer itself, so nothing here may keep what it said. */
  openPublicLink: OpenPublicLink;
  openChatArtifact: OpenChatArtifact;
}

/** What someone sees in a place inside a page. */
export interface OpenedSlot {
  /** The page around it. */
  outer: ServedArtifact;
  embed: ArtifactEmbed;
  /** The artifact in it, as it is served there. */
  inner: ServedArtifact;
}

/** A page that somebody opened, and who that is. */
interface ReadPage {
  viewer: IUser;
  page: ServedArtifact;
}

export interface ServedVersions {
  /**
   * The version of a grant, while whoever it was made for may still see it. Uses an answer again for
   * a short time.
   */
  load: (grant: ServedGrant) => Promise<ServedArtifact | null>;
  /** What a place shows now. Null for every reason there is, and always asked anew. */
  openSlot: (ticket: SlotTicket) => Promise<OpenedSlot | null>;
  /**
   * Whether what a public link or a shared chat showed at an address would still be shown to
   * whoever it was made for. An open page asks this, so it is decided as recently as for a link.
   */
  isShownStill: (grant: ServedGrant) => Promise<boolean>;
}

/**
 * Whether a link still shows the version of an address. A pinned link shows only that one. One
 * that follows the live version also leaves the pages open that it opened before a change.
 */
const isShown = (link: PublicArtifact, grant: LinkGrant): boolean =>
  link.artifactId === grant.artifactId &&
  link.tenantId === grant.tenantId &&
  (link.version === grant.version || (link.newest && grant.newest));

/**
 * The address of a view names the tenant, because whoever opens it has no session. Also when it
 * names none: the tenant of somebody who is signed in must not decide what is found.
 */
export const inTenantOf = <T>(
  { tenantId }: Pick<ServedGrant, 'tenantId'>,
  run: () => Promise<T>,
): Promise<T> => tenantStorage.run({ tenantId }, run);

/**
 * Frames of one tab can always send each other messages. So in a page with live data everything is
 * served as strictly as a live version, also what is not: it could be handed that data. It opens
 * no links then, because nobody has looked which ones are its own. A document runs nothing of its
 * own, so it takes no messages.
 */
function within(outer: ServedArtifact, { embeds: _own, ...inner }: ServedArtifact): ServedArtifact {
  const isStrict = outer.live !== undefined && !inner.live && !isRead(inner);
  return isStrict ? { ...inner, live: { calls: NO_ARTIFACT_CALLS, links: [] } } : inner;
}

const forWhom = (grant: ViewGrant): unknown[] => {
  if ('linkId' in grant) {
    return [grant.linkId, grant.revision];
  }
  if ('shareId' in grant) {
    const { shareId, reader } = grant;
    return [shareId, reader && [reader.tenantId, reader.userId, reader.credentials]];
  }
  return [grant.userId, grant.credentials];
};

const keyOf = (...parts: unknown[]): string => JSON.stringify(parts);

/** Everything that a request without a session may read, and what it takes. */
export function createServedVersions(deps: ServedVersionDeps): ServedVersions {
  const { db, check, isBanned, getAppConfig } = deps;
  const viewers = createViewerAccess(deps);
  const findPublisher = createFindPublisher({ db, isBanned });
  /** Several, so that visitors of links push out nothing that signed-in people need. */
  const recent = createRecent<ServedArtifact>(RECENT);
  const places = createRecent<ServedArtifact>(PLACE);
  const pages = createRecent<ReadPage>(PAGE);
  const shown = createRecent<ServedArtifact>(RECENT);
  const chats = createRecent<ServedArtifact>(RECENT);
  const links = createRecent<string>(OPEN);
  const still = createRecent<true>(OPEN);

  const read = (key: ServedArtifactKey): Promise<ServedArtifact | null> =>
    inTenantOf(key, () => db.getServedArtifact(key));

  /** The version an address names, or the one that is meant when there is no address yet. */
  function pick(
    page: ServedArtifact | null,
    { slot }: SlotTicket,
    asked?: number,
  ): { page: ServedArtifact; embed: ArtifactEmbed; number?: number } | null {
    const embed = page?.embeds?.find(({ name }) => name === slot);
    if (!page || !embed || (asked !== undefined && (embed.version ?? asked) !== asked)) {
      return null;
    }
    return { page, embed, number: asked ?? embed.version };
  }

  /** The link is asked every time. Only the version is kept, and a version never changes. */
  async function loadShown(grant: LinkGrant): Promise<ServedArtifact | null> {
    const link = await deps.openPublicLink(grant.linkId, grant.revision);
    if (!link || !isShown(link, grant)) {
      return null;
    }
    const { tenantId, artifactId, version } = grant;
    return shown(keyOf(tenantId, artifactId, version), () => read(grant));
  }

  async function loadIncluded(grant: ChatGrant): Promise<ServedArtifact | null> {
    const artifact = await deps.openChatArtifact(grant);
    return artifact && artifact.tenantId === grant.tenantId ? read(grant) : null;
  }

  async function findPage(grant: PersonGrant): Promise<ReadPage | null> {
    const [viewer, page] = await Promise.all([viewers.load(grant), db.getServedArtifact(grant)]);
    return viewer && page && (await viewers.mayRead(viewer, page.id)) ? { viewer, page } : null;
  }

  const loadRead = async (grant: PersonGrant): Promise<ServedArtifact | null> =>
    (await findPage(grant))?.page ?? null;

  /** What this person would get if they opened the artifact by itself. Runs in their tenant. */
  async function readSlot(
    outer: PersonGrant,
    ticket: SlotTicket,
    asked?: number,
  ): Promise<OpenedSlot | null> {
    const { tenantId } = outer;
    const key = keyOf(forWhom(outer), tenantId, outer.artifactId, outer.version);
    const found = await pages(key, () => findPage(outer));
    const picked = found && pick(found.page, ticket, asked);
    if (!picked) {
      return null;
    }
    const { viewer } = found;
    const { page, embed, number: version } = picked;
    const [config, inner] = await Promise.all([
      viewers.settingsOf(viewer),
      db.getServedArtifact({ artifactId: embed.artifactId, version, tenantId }),
    ]);
    const isOpen =
      embedSettingsOf(config).enabled && inner && (await viewers.mayRead(viewer, inner.id));
    return isOpen ? { outer: page, embed, inner } : null;
  }

  /**
   * The public link of an artifact inside a page that is itself shown by one. Whoever made the page
   * public must be allowed to share this one as well: their link shows it to more people. Runs in
   * the tenant of the page.
   */
  async function findLink(outer: LinkGrant, artifactId: string): Promise<string | null> {
    const [own, link, artifact] = await Promise.all([
      db.getArtifactLink(outer.artifactId),
      db.getArtifactLink(artifactId),
      db.getArtifact(artifactId),
    ]);
    if (own?.linkId !== outer.linkId || !link || !artifact) {
      return null;
    }
    const publisher = await findPublisher(own.publishedBy.toString(), outer.tenantId);
    if (!publisher) {
      return null;
    }
    const [config, access] = await Promise.all([
      resolveStrictAppConfig(getAppConfig, publisher),
      check(publisher, artifact._id.toString(), 'share'),
    ]);
    return embedSettingsOf(config).enabled && access.ok ? link.linkId : null;
  }

  async function showSlot(
    outer: LinkGrant,
    ticket: SlotTicket,
    asked?: number,
  ): Promise<OpenedSlot | null> {
    const picked = pick(await loadShown(outer), ticket, asked);
    if (!picked) {
      return null;
    }
    const { page, embed, number } = picked;
    const { artifactId } = embed;
    const { linkId, revision, tenantId } = outer;
    /** Kept only until the link itself is asked, which is each time. */
    const known = await links(keyOf(tenantId, linkId, revision, artifactId), () =>
      inTenantOf(outer, () => findLink(outer, artifactId)),
    );
    const link = known ? await deps.openPublicLink(known) : null;
    if (!known || !link) {
      return null;
    }
    const version = number ?? link.version;
    /** Pages that were opened before a change stay open, if nothing here was pinned. */
    const newest = asked !== undefined && embed.version === undefined;
    const grant = { linkId: known, revision: 0, newest, artifactId, version, tenantId };
    const inner = await loadShown(grant);
    return inner && { outer: page, embed, inner };
  }

  /** Nothing moves on in a shared chat: it shows the versions that were shared with it. */
  async function includeSlot(
    outer: ChatGrant,
    ticket: SlotTicket,
    asked?: number,
  ): Promise<OpenedSlot | null> {
    const picked = pick(await loadIncluded(outer), ticket, asked);
    if (!picked) {
      return null;
    }
    const { page, embed, number } = picked;
    const { artifactId } = embed;
    const { shareId, reader, tenantId } = outer;
    const found = await deps.openChatArtifact({ shareId, reader, artifactId, version: number });
    const inner =
      found?.hasEmbeds && found.tenantId === tenantId
        ? await read({ artifactId, version: found.version, tenantId })
        : null;
    return inner && { outer: page, embed, inner };
  }

  function find(ticket: SlotTicket, asked?: number): Promise<OpenedSlot | null> {
    const { outer } = ticket;
    if ('linkId' in outer) {
      return showSlot(outer, ticket, asked);
    }
    return 'shareId' in outer
      ? includeSlot(outer, ticket, asked)
      : inTenantOf(outer, () => readSlot(outer, ticket, asked));
  }

  async function open(ticket: SlotTicket, asked?: number): Promise<OpenedSlot | null> {
    const opened = await find(ticket, asked);
    return opened && { ...opened, inner: within(opened.outer, opened.inner) };
  }

  async function isStillThere(grant: ServedGrant): Promise<true | null> {
    if ('slot' in grant) {
      const opened = await open(grant, grant.version);
      return opened?.embed.artifactId === grant.artifactId ? true : null;
    }
    if ('linkId' in grant) {
      return (await loadShown(grant)) ? true : null;
    }
    return 'shareId' in grant && (await loadIncluded(grant)) ? true : null;
  }

  async function isShownStill(grant: ServedGrant): Promise<boolean> {
    const viewer = 'slot' in grant ? grant.outer : grant;
    /** The link is remembered already, and two memories would add up. */
    if ('linkId' in viewer) {
      return (await isStillThere(grant)) === true;
    }
    const place = 'slot' in grant ? [grant.slot, viewer.artifactId, viewer.version] : [];
    const key = keyOf(forWhom(viewer), grant.tenantId, grant.artifactId, grant.version, place);
    return (await still(key, () => isStillThere(grant))) === true;
  }

  return {
    openSlot: (ticket) => open(ticket),
    isShownStill,

    load(grant) {
      const { tenantId, artifactId, version } = grant;
      if ('slot' in grant) {
        const { outer, slot } = grant;
        const look = async (): Promise<ServedArtifact | null> => {
          const opened = await open(grant, version);
          return opened?.embed.artifactId === artifactId ? opened.inner : null;
        };
        if ('linkId' in outer) {
          return look();
        }
        const page = [tenantId, outer.artifactId, outer.version, slot];
        const key = keyOf(forWhom(outer), page, artifactId, version);
        return 'shareId' in outer ? chats(key, look) : places(key, look);
      }
      if ('linkId' in grant) {
        return loadShown(grant);
      }
      const key = keyOf(forWhom(grant), tenantId, artifactId, version);
      return 'shareId' in grant
        ? chats(key, () => loadIncluded(grant))
        : recent(key, () => inTenantOf(grant, () => loadRead(grant)));
    },
  };
}
