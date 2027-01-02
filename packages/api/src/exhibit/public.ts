import { tenantStorage } from '@librechat/data-schemas';
import {
  Permissions,
  SystemRoles,
  PermissionTypes,
  EXHIBITS_CONFIG_KEY,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type {
  ArtifactLinkBasis,
  LeanArtifactLink,
  LinkPublisher,
  LeanArtifact,
  AuditAction,
  AllMethods,
  AppConfig,
} from '@librechat/data-schemas';
import type { TArtifactKind, TExhibitsConfig, TArtifactLinkEnds } from 'librechat-data-provider';
import type { ArtifactOperation, CheckArtifactAccess, FilterArtifactAccess } from './access';
import type { AdminAuditEvent, RecordAuditEntry } from '~/admin/audit';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { GetAppConfigOptions } from '~/app/service';
import type { ServerRequest } from '~/types/http';
import type { ArtifactCaller } from './outcome';
import { createAdminAuditEmitter, isAuditFailClosed } from '~/admin/audit';
import { isSharedLinksEnabled } from '~/shared-links/config';
import { resolveStrictAppConfig } from '~/app/service';
import { getSafeErrorMetadata } from '~/utils/errors';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Far enough for anybody, and within what a date can hold. */
const LONGEST_DAYS = 3_650;
/** The form of an id. Anything else is refused before it costs a lookup or a place in memory. */
const LINK_ID = /^[A-Za-z0-9_-]{32}$/;
/** The deletion mark is left out of a user unless it is asked for. */
const PUBLISHER_FIELDS = 'role tenantId idOnTheSource +agentTriggerDeletionStartedAt';

/**
 * How long a server uses an answer about a link again. What its owner withdraws is gone within 30
 * seconds, also from a page that is open: that one asks again every 17 seconds at most, which
 * leaves this much for what a server remembers.
 */
export const ANSWER_MS = 10_000;

/**
 * The first is part of that promise. The second makes guessing cheap without keeping a restored
 * artifact closed. Not settings, for the same reasons as on the artifact origin. Two memories, so
 * that made-up ids push out no real answer, and both are full at `maxCount`.
 */
const ANSWERS = { maxAge: ANSWER_MS, maxCount: 1_000 };
const REFUSALS = { maxAge: 5_000, maxCount: 1_000 };

type PublicLinkSettings = TExhibitsConfig['publicLinks'];

/**
 * A server of an earlier release may have left a configuration in the cache without this setting,
 * or without its newer fields.
 */
const settingsIn = (config: AppConfig | undefined): PublicLinkSettings =>
  exhibitsConfigSchema.shape.publicLinks.parse(config?.[EXHIBITS_CONFIG_KEY]?.publicLinks);

/** Whether public links work at all for whoever this configuration applies to. */
export const arePublicLinksOn = (config: AppConfig | undefined, env: NodeJS.ProcessEnv): boolean =>
  config?.[EXHIBITS_CONFIG_KEY]?.enabled === true &&
  settingsIn(config).enabled &&
  isSharedLinksEnabled(env);

/** For the startup configuration of a signed-in person: whether to offer public links at all. */
export const publicLinkCapabilities = (
  config: AppConfig | undefined,
  env: NodeJS.ProcessEnv,
): { exhibitsPublicLinks: boolean } => ({ exhibitsPublicLinks: arePublicLinksOn(config, env) });

/** The limits of public links, read from a configuration that may be from an earlier release. */
export const publicLinkLimitsOf = (
  config: AppConfig | undefined,
): Pick<
  PublicLinkSettings,
  'opensPerMinute' | 'refusalsPerMinute' | 'changesPerMinute' | 'maxRestoreChats'
> => settingsIn(config);

/**
 * When a link ends. `maxDays` also counts for links from before it was set, and from when the end
 * was chosen: a change that leaves the end alone must not make the link last longer.
 */
function endOf(
  { expiresAt, endChosenAt }: Pick<LeanArtifactLink, 'expiresAt' | 'endChosenAt'>,
  { maxDays }: PublicLinkSettings,
): Date | undefined {
  if (maxDays === undefined) {
    return expiresAt;
  }
  const latest = endChosenAt.getTime() + maxDays * DAY_MS;
  return new Date(Math.min(latest, expiresAt?.getTime() ?? latest));
}

/** What may be chosen as the end of a link. The menu offers it, and a choice is held to it. */
function choicesOf({ defaultDays, maxDays }: PublicLinkSettings): TArtifactLinkEnds {
  const most = maxDays ?? LONGEST_DAYS;
  return { usual: Math.min(defaultDays, most), most, endless: maxDays === undefined };
}

/** What a link opens, for someone about whom nothing is known. Nothing here names a person. */
export interface PublicArtifact {
  tenantId?: string;
  artifactId: string;
  title: string;
  kind: TArtifactKind;
  /** The state of the link this was read from. Grows with each change. */
  revision: number;
  /** The version the link shows now. */
  version: number;
  /** Whether the link follows the live version, or names this one. */
  newest: boolean;
  live?: true;
  expiresAt?: Date;
}

export interface PublicAccessDeps {
  db: Pick<
    AllMethods,
    | 'getUserById'
    | 'getArtifact'
    | 'getRoleByName'
    | 'getArtifactVersion'
    | 'findArtifactLinkTenant'
  >;
  check: CheckArtifactAccess;
  /** The check that sign-in uses. It knows the account only, not the network address. */
  isBanned: (userId: string) => Promise<boolean>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig | undefined>;
  env: NodeJS.ProcessEnv;
}

/**
 * Null for every reason there is, so that nobody learns whether an address was ever valid.
 *
 * `revision` is a state of the link that the caller knows to exist, from a signed address. An
 * answer from before it is looked up again: otherwise this server would refuse, for as long as it
 * remembers, the version that another one has just shown.
 */
export type OpenPublicLink = (linkId: string, revision?: number) => Promise<PublicArtifact | null>;

/** Whether the role lets its members make artifacts public. */
async function mayMakePublic(
  { getRoleByName }: Pick<AllMethods, 'getRoleByName'>,
  role: string,
): Promise<boolean> {
  const granted = (await getRoleByName(role))?.permissions?.[PermissionTypes.ARTIFACTS];
  return granted?.[Permissions.USE] === true && granted[Permissions.SHARE_PUBLIC] === true;
}

/** The settings for the links of this person, or null if they may not make anything public now. */
async function settingsFor(
  {
    db,
    env,
    getAppConfig,
  }: Pick<PublicAccessDeps, 'env' | 'getAppConfig'> & {
    db: Pick<AllMethods, 'getRoleByName'>;
  },
  publisher: CapabilityUser,
): Promise<PublicLinkSettings | null> {
  const [config, roleAllows] = await Promise.all([
    resolveStrictAppConfig(getAppConfig, publisher),
    mayMakePublic(db, publisher.role),
  ]);
  return arePublicLinksOn(config, env) && roleAllows ? settingsIn(config) : null;
}

/** Nobody, if the account is being deleted. */
function toPublisher(id: string, user: Omit<LinkPublisher, '_id'> | null): CapabilityUser | null {
  if (!user || user.agentTriggerDeletionStartedAt != null) {
    return null;
  }
  const { role = SystemRoles.USER, tenantId, idOnTheSource = null } = user;
  return { id, role, tenantId: tenantId ?? undefined, idOnTheSource };
}

/** Finds the person a link rests on, with their rights as they are now. */
export type FindPublisher = (id: string, tenantId?: string) => Promise<CapabilityUser | null>;

export const createFindPublisher =
  ({
    db,
    isBanned,
  }: {
    db: Pick<AllMethods, 'getUserById'>;
    isBanned: PublicAccessDeps['isBanned'];
  }): FindPublisher =>
  async (id, tenantId) => {
    const [user, banned] = await Promise.all([db.getUserById(id, PUBLISHER_FIELDS), isBanned(id)]);
    const publisher = toPublisher(id, user);
    return !banned && publisher?.tenantId === tenantId ? publisher : null;
  };

/** Holds up to `maxCount` values for `maxAge` milliseconds each. The oldest goes first. */
function createMemory<T>({ maxAge, maxCount }: { maxAge: number; maxCount: number }) {
  const entries = new Map<string, { since: number; value: T }>();
  return {
    get(key: string): T | undefined {
      const known = entries.get(key);
      return known && Date.now() - known.since < maxAge ? known.value : undefined;
    },
    /** `since` is from before the lookup, so that a slow one is not used longer. */
    set(key: string, value: T, since: number): void {
      entries.delete(key);
      entries.set(key, { since, value });
      const [oldest] = entries.keys();
      if (entries.size > maxCount) {
        entries.delete(oldest);
      }
    },
    delete: (key: string): boolean => entries.delete(key),
  };
}

/**
 * Decides whether a public link works, each time it is used. A link is only as good as the right
 * of the person who chose its present state: if they are banned, leave, or lose the role or the
 * grant, it stops. A lookup that fails throws and is not remembered.
 */
export function createPublicAccess({
  db,
  env,
  check,
  isBanned,
  getAppConfig,
}: PublicAccessDeps): OpenPublicLink {
  const findPublisher = createFindPublisher({ db, isBanned });
  const answers = createMemory<PublicArtifact>(ANSWERS);
  const refusals = createMemory<true>(REFUSALS);
  /** Lookups that have not ended, so that the many requests of one page share theirs. */
  const running = new Map<string, Promise<PublicArtifact | null>>();

  /** Runs in the tenant of the link. */
  async function resolve(
    { artifactId, version, revision, publishedBy, ...link }: LeanArtifactLink,
    tenantId?: string,
  ): Promise<PublicArtifact | null> {
    const [publisher, artifact] = await Promise.all([
      findPublisher(publishedBy.toString(), tenantId),
      db.getArtifact(artifactId),
    ]);
    if (!publisher || !artifact || artifact.archivedAt) {
      return null;
    }
    const number = version ?? artifact.currentVersion;
    const [settings, access, shown] = await Promise.all([
      settingsFor({ db, env, getAppConfig }, publisher),
      check(publisher, artifact._id.toString(), 'share'),
      db.getArtifactVersion(artifact, number),
    ]);
    if (!settings || !access.ok || !shown) {
      return null;
    }
    return {
      tenantId,
      artifactId,
      title: artifact.title,
      kind: artifact.kind,
      revision,
      version: number,
      newest: version === undefined,
      ...(shown.live && { live: true }),
      expiresAt: endOf(link, settings),
    };
  }

  async function find(linkId: string): Promise<PublicArtifact | null> {
    const found = await db.findArtifactLinkTenant(linkId);
    if (!found) {
      return null;
    }
    const { tenantId, link } = found;
    /** Also without a tenant: the one of a signed-in visitor must not decide what is found. */
    return tenantStorage.run({ tenantId }, async () => resolve(link, tenantId));
  }

  const isOver = ({ expiresAt }: PublicArtifact): boolean =>
    expiresAt !== undefined && expiresAt.getTime() <= Date.now();

  async function lookUp(linkId: string): Promise<PublicArtifact | null> {
    const since = Date.now();
    const found = await find(linkId);
    if (!found || isOver(found)) {
      answers.delete(linkId);
      refusals.set(linkId, true, since);
      return null;
    }
    answers.set(linkId, found, since);
    return found;
  }

  return async function open(linkId, revision = 0): Promise<PublicArtifact | null> {
    if (!LINK_ID.test(linkId) || !isSharedLinksEnabled(env)) {
      return null;
    }
    const known = answers.get(linkId);
    if (known && known.revision >= revision) {
      return isOver(known) ? null : known;
    }
    if (refusals.get(linkId)) {
      return null;
    }
    const shared = running.get(linkId);
    if (shared) {
      const found = await shared;
      return !found || found.revision >= revision ? found : open(linkId, revision);
    }
    const lookup = lookUp(linkId).finally(() => running.delete(linkId));
    running.set(linkId, lookup);
    return lookup;
  };
}

/** The public link of an artifact, for people who may share it. */
export interface PublicLink {
  linkId: string;
  /** Names this state of the link, to be sent along with a change. */
  revision: number;
  /** Null if it follows the live version. */
  version: number | null;
  /** Null if it has no end. */
  expiresAt: Date | null;
  createdAt: Date;
  /** It opens nothing, because the person it rests on may not make the artifact public now. */
  isBlocked?: true;
}

export interface PublicLinkInput {
  /** The link on the person's screen, or null if there was none. */
  seen: Pick<PublicLink, 'linkId' | 'revision'> | null;
  /** Null to follow the live version. Then each change to the artifact is public at once. */
  version: number | null;
  /**
   * Days from now, or null for no end. Left out, the end of the link stays as it is, and a new
   * link gets the default.
   */
  days?: number | null;
  /** Gives the artifact another address. The one from before stops working. */
  replace?: boolean;
}

export type PublicLinkFailure =
  /** Public links are switched off, or not for this person. */
  | { code: 'links_disabled' }
  | { code: 'not_found' | 'forbidden' | 'version_not_found' }
  | { code: 'invalid_end'; maxDays: number }
  | { code: 'link_conflict'; current: PublicLink | null };

export type PublicLinkOutcome<T> = { ok: true; value: T } | { ok: false; error: PublicLinkFailure };

/** Writes what was done to a link to the audit log. */
export interface PublicLinkAudit {
  /** Before a change. Throws if this deployment requires entries and it cannot be written. */
  announce: (event: AdminAuditEvent) => Promise<void>;
  /** After it. Never throws, because the change has already happened. */
  settle: (event: AdminAuditEvent) => Promise<void>;
}

export interface PublicLinkDeps {
  db: Pick<
    AllMethods,
    | 'getArtifact'
    | 'getRoleByName'
    | 'getArtifactLink'
    | 'saveArtifactLink'
    | 'listArtifactLinks'
    | 'listLinkPublishers'
    | 'withdrawArtifactLink'
  >;
  check: CheckArtifactAccess;
  filter: FilterArtifactAccess;
  isBanned: PublicAccessDeps['isBanned'];
  getAppConfig: PublicAccessDeps['getAppConfig'];
  env: NodeJS.ProcessEnv;
  logger: { error: (...args: unknown[]) => void };
}

/** An artifact by both of its ids: `_id` is the one that grants refer to. */
export type LinkedArtifact = Pick<LeanArtifact, '_id' | 'artifactId'>;

/**
 * Manages the public links of artifacts. Runs as the person who asks, in their tenant, and is
 * the only way to make one: no grant and no setting ever opens an artifact by itself.
 */
export interface PublicLinks {
  /** Deployment-wide switch, independent of the caller and the publisher. */
  enabled: () => boolean;
  get: (caller: ArtifactCaller, id: string) => Promise<PublicLinkOutcome<PublicLink | null>>;
  /**
   * Which of these artifacts have a link that opens them, or would if they were not archived.
   * Does not check the rights of who asks: only whoever may share an artifact may be told. The
   * settings of each publisher decide, independently of the caller.
   */
  among: (artifacts: LinkedArtifact[]) => Promise<Set<string>>;
  /** The ends the person may choose from, or nothing for who may not make links. */
  ends: (caller: ArtifactCaller) => Promise<TArtifactLinkEnds | undefined>;
  save: (
    caller: ArtifactCaller,
    id: string,
    input: PublicLinkInput,
    audit: PublicLinkAudit,
  ) => Promise<PublicLinkOutcome<PublicLink>>;
  /** Also open to whoever manages artifacts, and while public links are switched off. */
  withdraw: (
    caller: ArtifactCaller,
    id: string,
    audit: PublicLinkAudit,
  ) => Promise<PublicLinkOutcome<{ withdrawn: boolean }>>;
}

export function createPublicLinkAuditor(
  recordAuditEntry: RecordAuditEntry,
): (req: ServerRequest) => PublicLinkAudit {
  const logPrefix = '[exhibit]';
  const announce = createAdminAuditEmitter({
    logPrefix,
    recordAuditEntry,
    failClosed: isAuditFailClosed(),
  });
  const settle = createAdminAuditEmitter({ logPrefix, recordAuditEntry });
  return (req) => ({
    announce: (event) => announce(req, event),
    settle: (event) => settle(req, event),
  });
}

/** Names the artifact and the choice. The id of the link is a secret and stays out. */
const auditOf = (
  action: AuditAction,
  artifactId: string,
  chosen?: { version: number | null; expiresAt?: Date | null },
): AdminAuditEvent => ({
  action,
  severity: 'warning',
  target: { type: 'artifact', id: artifactId },
  ...(chosen && {
    metadata: {
      version: chosen.version ?? 'newest',
      ...(chosen.expiresAt !== undefined && { expiresAt: chosen.expiresAt?.toISOString() ?? null }),
    },
  }),
});

const actionOf = ({ seen, replace }: PublicLinkInput): AuditAction => {
  if (!seen) {
    return 'artifact_link.created';
  }
  return replace ? 'artifact_link.replaced' : 'artifact_link.updated';
};

export function createPublicLinks({
  db,
  env,
  check,
  filter,
  logger,
  isBanned,
  getAppConfig,
}: PublicLinkDeps): PublicLinks {
  const toLink = (row: LeanArtifactLink, config: AppConfig): PublicLink => ({
    linkId: row.linkId,
    revision: row.revision,
    version: row.version ?? null,
    expiresAt: endOf(row, settingsIn(config)) ?? null,
    createdAt: row.createdAt,
  });

  async function authorize(
    { user }: ArtifactCaller,
    id: string,
    operation: ArtifactOperation,
  ): Promise<PublicLinkOutcome<LinkedArtifact>> {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return { ok: false, error: { code: 'not_found' } };
    }
    const access = await check(user, artifact._id.toString(), operation);
    return access.ok ? { ok: true, value: artifact } : access;
  }

  /** Undefined leaves the end of an existing link as it is. */
  function chooseEnd(
    { days, seen }: PublicLinkInput,
    settings: PublicLinkSettings,
  ): PublicLinkOutcome<Date | null | undefined> {
    const { usual, most, endless } = choicesOf(settings);
    const chosen = days === undefined && !seen ? usual : days;
    if (chosen === undefined) {
      return { ok: true, value: undefined };
    }
    if (chosen === null) {
      return endless
        ? { ok: true, value: null }
        : { ok: false, error: { code: 'invalid_end', maxDays: most } };
    }
    return Number.isInteger(chosen) && chosen >= 1 && chosen <= most
      ? { ok: true, value: new Date(Date.now() + chosen * DAY_MS) }
      : { ok: false, error: { code: 'invalid_end', maxDays: most } };
  }

  async function ends({ user, config }: ArtifactCaller): Promise<TArtifactLinkEnds | undefined> {
    if (!arePublicLinksOn(config, env) || !(await mayMakePublic(db, user.role))) {
      return undefined;
    }
    return choicesOf(settingsIn(config));
  }

  /**
   * The artifacts whose link works, by the rule that opening one follows. Reads the people once,
   * and once for each of them what they may do, however many links there are. Does not look for the
   * version: a link keeps the one it names.
   */
  async function working(
    artifacts: LinkedArtifact[],
    links: ArtifactLinkBasis[],
  ): Promise<Set<string>> {
    const byArtifact = new Map(links.map((link) => [link.artifactId, link]));
    const linked = artifacts.flatMap(({ _id, artifactId }) => {
      const link = byArtifact.get(artifactId);
      return link ? [{ id: _id.toString(), by: link.publishedBy.toString(), link }] : [];
    });
    const users = await db.listLinkPublishers([...new Set(linked.map(({ by }) => by))]);
    const found = await Promise.all(
      users.map(async (user) => {
        const publisher = toPublisher(user._id.toString(), user);
        if (!publisher) {
          return [];
        }
        const own = linked.filter(
          ({ by, link }) =>
            by === publisher.id && (link.tenantId ?? undefined) === publisher.tenantId,
        );
        const [banned, settings, shareable] = await Promise.all([
          isBanned(publisher.id),
          settingsFor({ db, env, getAppConfig }, publisher),
          filter(
            publisher,
            own.map(({ id }) => id),
            'share',
          ),
        ]);
        if (banned || !settings) {
          return [];
        }
        return own.filter(
          ({ id, link }) =>
            shareable.has(id) && (endOf(link, settings)?.getTime() ?? Infinity) > Date.now(),
        );
      }),
    );
    return new Set(found.flat().map(({ link }) => link.artifactId));
  }

  async function among(artifacts: LinkedArtifact[]): Promise<Set<string>> {
    if (!isSharedLinksEnabled(env)) {
      return new Set();
    }
    return working(
      artifacts,
      await db.listArtifactLinks(artifacts.map(({ artifactId }) => artifactId)),
    );
  }

  /** The link for someone who may share the artifact, with whether it opens anything. */
  async function describe(
    row: LeanArtifactLink,
    artifact: LinkedArtifact,
    config: AppConfig,
  ): Promise<PublicLink> {
    const isWorking = (await working([artifact], [row])).has(row.artifactId);
    return { ...toLink(row, config), ...(!isWorking && { isBlocked: true }) };
  }

  async function get(
    caller: ArtifactCaller,
    id: string,
  ): Promise<PublicLinkOutcome<PublicLink | null>> {
    const opened = await authorize(caller, id, 'share');
    if (!opened.ok) {
      return opened;
    }
    const row = await db.getArtifactLink(id);
    return { ok: true, value: row && (await describe(row, opened.value, caller.config)) };
  }

  async function save(
    caller: ArtifactCaller,
    id: string,
    input: PublicLinkInput,
    audit: PublicLinkAudit,
  ): Promise<PublicLinkOutcome<PublicLink>> {
    const { user, config } = caller;
    const opened = await authorize(caller, id, 'share');
    if (!opened.ok) {
      return opened;
    }
    if (!arePublicLinksOn(config, env)) {
      return { ok: false, error: { code: 'links_disabled' } };
    }
    if (!(await mayMakePublic(db, user.role))) {
      return { ok: false, error: { code: 'forbidden' } };
    }
    const end = chooseEnd(input, settingsIn(config));
    if (!end.ok) {
      return end;
    }
    const { seen, version, replace } = input;
    const event = auditOf(actionOf(input), id, { version, expiresAt: end.value });
    await audit.announce({ ...event, outcome: 'pending' });
    const change = {
      seen,
      replace,
      artifactId: id,
      expiresAt: end.value,
      publishedBy: user.id,
      version: version ?? undefined,
    };
    const saved = await db.saveArtifactLink(change).catch(async (error) => {
      await audit.settle({ ...event, outcome: 'failure' });
      throw error;
    });
    await audit.settle({ ...event, outcome: saved.ok ? 'success' : 'failure' });
    if (saved.ok) {
      return { ok: true, value: toLink(saved.value, config) };
    }
    if (saved.error.code === 'version_not_found') {
      return { ok: false, error: { code: 'version_not_found' } };
    }
    const { current } = saved.error;
    return {
      ok: false,
      error: {
        code: 'link_conflict',
        current: current && (await describe(current, opened.value, config)),
      },
    };
  }

  async function withdraw(
    caller: ArtifactCaller,
    id: string,
    audit: PublicLinkAudit,
  ): Promise<PublicLinkOutcome<{ withdrawn: boolean }>> {
    const opened = await authorize(caller, id, 'withdraw');
    if (!opened.ok) {
      return opened;
    }
    const event = auditOf('artifact_link.withdrawn', id);
    try {
      const withdrawn = await db.withdrawArtifactLink(id);
      if (withdrawn) {
        await audit.settle({ ...event, outcome: 'success' });
      }
      return { ok: true, value: { withdrawn } };
    } catch (error) {
      logger.error('[exhibit] A public link was not withdrawn', getSafeErrorMetadata(error));
      await audit.settle({ ...event, outcome: 'failure' });
      throw error;
    }
  }

  return { get, ends, save, among, withdraw, enabled: () => isSharedLinksEnabled(env) };
}
