import { hasLiveEmbed, NO_ARTIFACT_CALLS, SystemCapabilities } from '@librechat/data-schemas';
import {
  ResourceType,
  PermissionBits,
  EXHIBITS_CONFIG_KEY,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type {
  LeanArtifactBlob,
  LeanArtifactMarkup,
  PublishArtifactInput,
  ArtifactFileInput,
  ArtifactFileSource,
  CreateArtifactInput,
  ArtifactAudience,
  ArtifactFailure,
  ArtifactAnswer,
  ArtifactLimits,
  ArtifactOrigin,
  ArtifactSources,
  ArtifactSnapshot,
  ArtifactKind,
  IArtifactFile,
  BuildArtifact,
  LeanArtifact,
  AllMethods,
  AppConfig,
} from '@librechat/data-schemas';
import type {
  TSavedArtifactMarkup,
  TArtifactVersionList,
  TArtifactMarkup,
  TArtifactVersion,
  TArtifactDetail,
  TExhibitsConfig,
  TStartupConfig,
  TArtifactError,
  TArtifactEntry,
  TArtifactExposure,
  TArtifactList,
  TArtifactView,
  TArtifactLive,
  TArtifact,
} from 'librechat-data-provider';
import type {
  VersionListInput,
  PublishInput,
  CreateInput,
  UpdateInput,
  CopyInput,
  ListInput,
} from './input';
import type { CapabilityUser, HasCapabilityFn } from '~/middleware/capabilities';
import type { ArtifactCaller, ArtifactFailed, ArtifactOutcome } from './outcome';
import type { ArtifactOperation, CheckArtifactAccess } from './access';
import type { GrantPermission } from '~/agents/host/own';
import type { ArtifactBuilder } from './builder';
import type { ArtifactRecords } from './records';
import type { ArtifactNotes } from './notes';
import type { ArtifactStore } from './store';
import type { ChatArtifacts } from './chat';
import type { PublicLinks } from './public';
import type { ReportInput } from './report';
import { assertArtifactAllowed, assertArtifactSourcesAllowed } from './filter';
import { toArtifact, toDetail, toVersion, toVersionSummary } from './view';
import { getContentFilterError } from '~/middleware/contentFilter';
import { markupSettingsOf, withoutPageWords } from './markup';
import { changedEmbeds, writeEmbeds } from './embed/declare';
import { createConcurrencyLimiter } from '~/utils/promise';
import { reportSettingsOf, withoutWords } from './report';
import { readCalls, writeCalls } from './live/declare';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createEmbedReview } from './embed/review';
import { createArtifactRecords } from './records';
import { grantOwner } from '~/agents/host/own';
import { createArtifactNotes } from './notes';
import { buildSettingsOf } from './builder';
import { findLinks } from './live/links';

const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A no is only read in the seconds after the question. */
const DECLINE_MS = 10 * 60 * 1000;
const OWNER_BITS =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

export type { ArtifactCaller, ArtifactFailed, ArtifactOutcome } from './outcome';

export interface ArtifactFile {
  path: string;
  size: number;
  sha256: string;
  /** Loads the content. Separate, so an unchanged file costs no storage request. */
  read: () => Promise<Buffer>;
}

/** Set by callers that write for a model. Without it, a version counts as made by the person. */
export interface ArtifactCall {
  /** Names this one call. Repeating it returns what it made the first time. */
  key?: string;
  origin: ArtifactOrigin;
  /** Ends a build that nobody waits for any more. What is being stored is finished. */
  signal?: AbortSignal;
}

/** `replayed`: the same call had made this version before. */
export type ArtifactChange = TArtifactDetail & { replayed?: true };

/** An artifact at one version, with everything needed to show or change its files. */
export interface OpenArtifact {
  artifact: TArtifact;
  /** Null if the version does not exist or is no longer kept. */
  version: TArtifactVersion | null;
  audience: ArtifactAudience;
  /** Contents by path. Paths the version does not have are left out. */
  read: (paths: readonly string[], signal?: AbortSignal) => Promise<Map<string, Buffer>>;
}

export interface ArtifactServiceDeps {
  db: Pick<
    AllMethods,
    | 'getArtifact'
    | 'listArtifacts'
    | 'purgeArtifact'
    | 'countArtifacts'
    | 'getUserNames'
    | 'findPublicResourceIds'
    | 'createArtifact'
    | 'updateArtifact'
    | 'publishArtifact'
    | 'getArtifactBlob'
    | 'getArtifactAnswer'
    | 'getArtifactBlobs'
    | 'hasCreatedArtifact'
    | 'findCreatedArtifact'
    | 'getArtifactAudience'
    | 'getArtifactLink'
    | 'findEntriesByResource'
    | 'tombstoneArtifact'
    | 'getUserPrincipals'
    | 'getArtifactVersion'
    | 'getArtifactSnapshot'
    | 'setArtifactArchived'
    | 'labelArtifactVersion'
    | 'saveArtifactReport'
    | 'saveArtifactMarkup'
    | 'getArtifactMarkup'
    | 'getArtifactRecords'
    | 'changeArtifactRecord'
    | 'nameArtifactNotes'
    | 'keepArtifactNotes'
    | 'listArtifactNotes'
    | 'deleteArtifactNote'
    | 'listArtifactVersions'
    | 'findAccessibleResources'
    | 'getEffectivePermissionsForResources'
  >;
  store: Pick<ArtifactStore, 'createReserver' | 'read'>;
  check: CheckArtifactAccess;
  builder: ArtifactBuilder;
  links: Pick<PublicLinks, 'among' | 'enabled'>;
  chats: Pick<ChatArtifacts, 'waiting'>;
  /** Tells who manages artifacts: they may archive and delete one without a grant on it. */
  hasCapability: HasCapabilityFn;
  grantPermission: GrantPermission;
  logger: { error: (...args: unknown[]) => void };
}

type Outcome<T> = Promise<ArtifactOutcome<T>>;

export interface ArtifactService {
  list: (caller: ArtifactCaller, input: ListInput) => Promise<TArtifactList>;
  create: (
    caller: ArtifactCaller,
    input: CreateInput,
    call?: ArtifactCall,
  ) => Outcome<ArtifactChange>;
  /** What this same call has created before, or undefined if it has not. */
  findMade: (
    caller: ArtifactCaller,
    call: ArtifactCall,
  ) => Promise<ArtifactOutcome<ArtifactChange> | undefined>;
  /**
   * Makes an artifact of the caller's own from one version of one they may view. Nothing else
   * comes along: no grants, public link, labels, other versions or reports.
   */
  copy: (
    caller: ArtifactCaller,
    id: string,
    input: CopyInput,
    call?: ArtifactCall,
    /** Has the last word on calls that would come along. */
    admit?: (live: TArtifactLive) => Promise<ArtifactOutcome<unknown>>,
  ) => Outcome<ArtifactChange>;
  get: (caller: ArtifactCaller, id: string) => Outcome<TArtifactView>;
  update: (caller: ArtifactCaller, id: string, input: UpdateInput) => Outcome<TArtifact>;
  exposure: (caller: ArtifactCaller, id: string) => Outcome<TArtifactExposure>;
  archive: (caller: ArtifactCaller, id: string, archived: boolean) => Outcome<TArtifact>;
  remove: (caller: ArtifactCaller, id: string) => Outcome<null>;
  publish: (
    caller: ArtifactCaller,
    id: string,
    input: PublishInput,
    call?: ArtifactCall,
  ) => Outcome<ArtifactChange>;
  /** One version, or the live one, for a caller who may read or change the content. */
  open: (
    caller: ArtifactCaller,
    id: string,
    operation: 'content' | 'edit',
    number?: number,
  ) => Outcome<OpenArtifact>;
  listVersions: (
    caller: ArtifactCaller,
    id: string,
    input: VersionListInput,
  ) => Outcome<TArtifactVersionList>;
  /** One version, or without a number the live one. */
  getVersion: (caller: ArtifactCaller, id: string, number?: number) => Outcome<TArtifactDetail>;
  label: (
    caller: ArtifactCaller,
    id: string,
    number: number,
    label: string | null,
  ) => Outcome<TArtifactVersion>;
  /** Keeps what the panel of this person found out about a version. */
  report: (caller: ArtifactCaller, id: string, number: number, input: ReportInput) => Outcome<null>;
  /** Keeps where this person marked a version, until the message that names it is sent. */
  markup: (
    caller: ArtifactCaller,
    id: string,
    number: number,
    input: TArtifactMarkup,
  ) => Outcome<TSavedArtifactMarkup>;
  /** A drawing of this person on an artifact that the caller has just opened. */
  findMarkup: (
    caller: ArtifactCaller,
    id: string,
    markupId: string,
  ) => Promise<LeanArtifactMarkup | null>;
  notes: ArtifactNotes;
  records: ArtifactRecords;
  /** What was reported to this person about a version that the caller has just opened or saved. */
  findReport: (
    caller: ArtifactCaller,
    id: string,
    number: number,
    ask: string,
  ) => Promise<ArtifactAnswer>;
  getFile: (
    caller: ArtifactCaller,
    id: string,
    number: number,
    path: string,
  ) => Outcome<ArtifactFile>;
}

const fail = (code: TArtifactError['error']['code']): ArtifactFailed => ({
  ok: false,
  error: { code },
});

function failed(error: ArtifactFailure, permissions: number): ArtifactFailed {
  if (error.code === 'version_conflict') {
    const current = toDetail(error.current, permissions);
    return { ok: false, error: { code: error.code, current } };
  }
  if (error.code === 'revision_conflict') {
    const artifact = toArtifact(error.current, permissions);
    return { ok: false, error: { code: error.code, current: { artifact, version: null } } };
  }
  return { ok: false, error };
}

const isSource = ({ built }: IArtifactFile): boolean => !built;

const BY_PERSON: ArtifactOrigin = { by: 'person' };

export const settingsOf = ({ config }: ArtifactCaller): TExhibitsConfig =>
  config[EXHIBITS_CONFIG_KEY] ?? exhibitsConfigSchema.parse({});

/** A server of an earlier release may have left a configuration without this setting in the cache. */
export const displayWaitOf = (caller: ArtifactCaller): number =>
  settingsOf(caller).tools.displayWaitMs ?? exhibitsConfigSchema.parse({}).tools.displayWaitMs;

/**
 * Why this person may not give an artifact calls. One that has them keeps them either way.
 */
function refuseLive(caller: ArtifactCaller, kind: ArtifactKind): ArtifactFailed | undefined {
  /** A server of an earlier release may have left a configuration without this in the cache. */
  if (settingsOf(caller).live?.enabled !== true) {
    return fail('live_disabled');
  }
  if (kind === 'html' || kind === 'react') {
    return undefined;
  }
  /** The others are shown by a page of ours, which makes no calls. */
  const message = 'live: only an artifact of the kind html or react can make calls';
  return {
    ok: false,
    error: { code: 'invalid_live', errors: [{ code: 'invalid_call', message }] },
  };
}

/** What the startup configuration tells a signed-in client about the artifact library. */
export const exhibitCapabilities = (
  config?: AppConfig,
): Pick<
  TStartupConfig,
  'exhibitsRecords' | 'exhibitsLive' | 'exhibitsMarkup' | 'exhibitsNotes' | 'exhibitsFileSizeLimit'
> & {
  exhibitsEnabled: boolean;
} => {
  const settings = config?.[EXHIBITS_CONFIG_KEY];
  if (settings?.enabled !== true) {
    return { exhibitsEnabled: false };
  }
  const limit = settings.fileSizeLimit ?? exhibitsConfigSchema.parse({}).fileSizeLimit;
  /** A server of an earlier release may have left a configuration without this in the cache. */
  const live = exhibitsConfigSchema.shape.live.parse(settings.live);
  const { cacheSeconds, minRefreshSeconds } = live;
  const markup = markupSettingsOf(config);
  return {
    exhibitsEnabled: true,
    exhibitsFileSizeLimit: Math.floor(limit * MB),
    ...(settings.records?.enabled && {
      exhibitsRecords: { refreshSeconds: settings.records.refreshSeconds },
    }),
    ...(live.enabled && { exhibitsLive: { cacheSeconds, minRefreshSeconds } }),
    ...(markup.enabled && { exhibitsMarkup: true as const }),
    ...(markup.enabled && markup.keep && { exhibitsNotes: true as const }),
  };
};

export function limitsOf(caller: ArtifactCaller): ArtifactLimits {
  const settings = settingsOf(caller);
  return {
    fileSize: Math.floor(settings.fileSizeLimit * MB),
    versionSize: Math.floor(settings.versionSizeLimit * MB),
    files: settings.maxFiles,
    versions: settings.maxVersions,
    labelled: settings.maxLabelled,
    uploads: settings.uploadConcurrency,
  };
}

/**
 * Everything a caller can do with an artifact. Access, limits and content filters are
 * applied here, so each way in gets the same rules. Reads may start before the access
 * check has answered; what they return is only used once it has allowed the call.
 */
export function createArtifactService(deps: ArtifactServiceDeps): ArtifactService {
  const { db, store, check, logger } = deps;
  const reviewEmbeds = createEmbedReview({ db, check });

  async function authorize(
    { user }: ArtifactCaller,
    id: string,
    operation: ArtifactOperation,
  ): Outcome<{ artifact: LeanArtifact; permissions: number }> {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const access = await check(user, artifact._id.toString(), operation);
    return access.ok ? { ok: true, value: { artifact, permissions: access.permissions } } : access;
  }

  /** Content in the database is at hand; only an object takes a request to file storage. */
  async function load(
    { content, storage, tenantId }: LeanArtifactBlob,
    config: AppConfig,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    if (content !== undefined) {
      return Buffer.from(content);
    }
    if (!storage) {
      throw new Error('[exhibit] Content has no location');
    }
    return store.read({ storage, tenantId }, config, signal);
  }

  /** All sources of a version with their content, or null when one of them is gone. */
  type LoadSources = (sources: ArtifactSources) => Promise<ArtifactFileInput[] | null>;

  /** Loads once, however often it is asked: it belongs to one call, which has one set of sources. */
  function sourceLoader(
    caller: ArtifactCaller,
    { artifactId, signal }: { artifactId?: string; signal?: AbortSignal },
  ): LoadSources {
    let loading: Promise<ArtifactFileInput[] | null> | undefined;
    const load = async ({ files }: ArtifactSources): Promise<ArtifactFileInput[] | null> => {
      const stored = files.flatMap((file) => ('blobId' in file ? [file] : []));
      const kept =
        artifactId === undefined ? new Map() : await readFiles(caller, artifactId, stored, signal);
      const limit = createConcurrencyLimiter(settingsOf(caller).uploadConcurrency);
      const sources = await Promise.all(
        files.map(async (file): Promise<ArtifactFileInput | null> => {
          const { path } = file;
          if ('content' in file) {
            return { path, content: file.content };
          }
          const content = 'load' in file ? await limit(file.load) : kept.get(path);
          return content === undefined ? null : { path, content };
        }),
      );
      /** Always in one order, so that the same sources are the same input. */
      const found = sources
        .filter((source) => source !== null)
        .sort((a, b) => (a.path < b.path ? -1 : 1));
      return found.length < files.length ? null : found;
    };
    return (sources) => (loading ??= load(sources));
  }

  /**
   * Builds the kind that cannot be shown as it is written. The database calls it when access, the
   * limits and repeats of the same call have been dealt with, so nothing is built in vain.
   */
  function builderFor(
    caller: ArtifactCaller,
    kind: ArtifactKind,
    load: LoadSources,
    signal?: AbortSignal,
  ): BuildArtifact | undefined {
    if (kind !== 'react') {
      return undefined;
    }
    return async (sources) => {
      if (!buildSettingsOf(caller.config).enabled) {
        return { ok: false, error: { code: 'build_unavailable' } };
      }
      const files = await load(sources);
      return files
        ? deps.builder.build(caller, { entry: sources.entry, files }, signal)
        : { ok: false, error: { code: 'version_not_found' } };
    };
  }

  const linkFinder =
    (load: LoadSources): NonNullable<PublishArtifactInput['findLinks']> =>
    async (sources) => {
      const files = await load(sources);
      return files
        ? { ok: true, value: findLinks(files) }
        : { ok: false, error: { code: 'version_not_found' } };
    };

  const reserver = ({ user, config }: ArtifactCaller) =>
    store.createReserver({ config, userId: user.id, tenantId: user.tenantId });

  /** Hidden at once. Whatever fails after that is finished by the sweep. */
  async function discard(artifactId: string): Promise<void> {
    const hidden = await db.tombstoneArtifact(artifactId);
    if (!hidden) {
      return;
    }
    await db.purgeArtifact(hidden).catch((error) => {
      logger.error('[exhibit] Deletion will be finished later', getSafeErrorMetadata(error));
    });
  }

  /** Contents by path, without those whose version has been removed meanwhile. */
  async function readFiles(
    caller: ArtifactCaller,
    artifactId: string,
    files: readonly IArtifactFile[],
    signal?: AbortSignal,
  ): Promise<Map<string, Buffer>> {
    signal?.throwIfAborted();
    const blobs = await db.getArtifactBlobs(
      artifactId,
      files.map(({ blobId }) => blobId),
    );
    signal?.throwIfAborted();
    const limit = createConcurrencyLimiter(settingsOf(caller).uploadConcurrency);
    const contents = new Map(
      await Promise.all(
        blobs.map((blob) =>
          limit(
            async (): Promise<[string, Buffer]> => [
              blob._id.toString(),
              await load(blob, caller.config, signal),
            ],
          ),
        ),
      ),
    );
    return new Map(
      files.flatMap(({ path, blobId }): [string, Buffer][] => {
        const content = contents.get(blobId.toString());
        return content ? [[path, content]] : [];
      }),
    );
  }

  const mayRemove = (permissions: number): boolean => (permissions & PermissionBits.DELETE) !== 0;
  /** Asked only when a grant does not already allow it. */
  const manages = (user: CapabilityUser): Promise<boolean> =>
    deps.hasCapability(user, SystemCapabilities.MANAGE_ARTIFACTS);

  async function list({ user }: ArtifactCaller, input: ListInput): Promise<TArtifactList> {
    const { scope, withOwners, withLinks, ...page } = input;
    const principals = await db.getUserPrincipals({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
    });
    const accessibleIds = await db.findAccessibleResources(
      principals,
      ResourceType.ARTIFACT,
      PermissionBits.VIEW,
    );
    const { artifacts, nextCursor } = await db.listArtifacts({
      ...page,
      accessibleIds,
      ...(scope === 'mine' && { author: user.id }),
      ...(scope === 'shared' && { excludeAuthor: user.id }),
    });
    const ids = artifacts.map(({ _id }) => _id);
    const rights = db.getEffectivePermissionsForResources(principals, ResourceType.ARTIFACT, ids);
    /** Only for the ones that the person may share, as nobody else may be told. */
    const findLinked = async () => {
      const known = await rights;
      const shareable = artifacts.filter(
        ({ _id }) => ((known.get(_id.toString()) ?? 0) & PermissionBits.SHARE) !== 0,
      );
      return deps.links.among(shareable);
    };
    const [permissions, names, publicIds, linked] = await Promise.all([
      rights,
      withOwners ? db.getUserNames(artifacts.map(({ author }) => author.toString())) : null,
      withOwners ? db.findPublicResourceIds(ResourceType.ARTIFACT, PermissionBits.VIEW, ids) : null,
      withLinks ? findLinked() : null,
    ]);
    const forEveryone = new Set(publicIds?.map(String));
    const data = artifacts.map((row): TArtifactEntry => {
      const id = row._id.toString();
      const author = row.author.toString();
      const isOwn = author === user.id;
      const owner = isOwn ? undefined : names?.get(author);
      const bits = permissions.get(id) ?? 0;
      return {
        ...toArtifact(row, bits),
        ...(owner && { owner }),
        ...(!isOwn && forEveryone.has(id) && { everyone: true }),
        ...(linked?.has(row.artifactId) && { isLinked: true }),
      };
    });
    const isManager =
      data.some(({ permissions }) => !mayRemove(permissions)) && (await manages(user));
    if (!isManager) {
      return { data, nextCursor };
    }
    return {
      data: data.map((entry) =>
        mayRemove(entry.permissions) ? entry : { ...entry, managed: true },
      ),
      nextCursor,
    };
  }

  const grantOwnership = (userId: string, id: string) =>
    grantOwner(deps.grantPermission, { type: ResourceType.ARTIFACT, id, userId });

  /**
   * A repeated create gives its caller the artifact only if the first attempt ended before it
   * did. Once anyone was granted access, the grants decide: they may have changed since.
   */
  async function reopen(
    { user }: ArtifactCaller,
    snapshot: ArtifactSnapshot,
  ): Outcome<ArtifactChange> {
    const id = snapshot.artifact._id.toString();
    const entries = await db.findEntriesByResource(ResourceType.ARTIFACT, id);
    if (entries.length === 0) {
      await grantOwnership(user.id, id);
      return { ok: true, value: { ...toDetail(snapshot, OWNER_BITS), replayed: true } };
    }
    const access = await check(user, id, 'content');
    return access.ok
      ? { ok: true, value: { ...toDetail(snapshot, access.permissions), replayed: true } }
      : access;
  }

  async function create(
    caller: ArtifactCaller,
    input: CreateInput,
    call?: ArtifactCall,
  ): Outcome<ArtifactChange> {
    const { live, embeds: shown = {}, ...rest } = input;
    const { title, description, files, kind } = rest;
    const embeds = writeEmbeds(shown);
    if (rest.records) {
      if (!settingsOf(caller).records?.enabled) {
        return fail('records_disabled');
      }
      if ((kind !== 'html' && kind !== 'react') || live || embeds.length > 0) {
        return fail('invalid_request');
      }
    }
    const isLive = live !== undefined || hasLiveEmbed(embeds);
    const refusal = isLive && refuseLive(caller, kind);
    if (refusal) {
      return refusal;
    }
    const refused = await reviewEmbeds(caller, kind, embeds);
    if (refused) {
      return refused;
    }
    const calls = live && writeCalls(live);
    const places = embeds.map(({ name }) => name);
    const texts = [description, call?.origin.reason, calls, ...places];
    assertArtifactAllowed(caller.config.filters, { names: [title], texts, files });
    /** Looked up first only where making it again is expensive. */
    const done = kind === 'react' && call ? await findMade(caller, call) : undefined;
    if (done) {
      return done;
    }
    const made = {
      ...rest,
      ...(embeds.length > 0 && { embeds }),
      ...(isLive && { live: { calls: calls ?? NO_ARTIFACT_CALLS, links: findLinks(files) } }),
      ...(rest.records && { live: { calls: NO_ARTIFACT_CALLS, links: [] } }),
    };
    return (await hasRoom(caller, call?.key)) ? make(caller, made, call) : fail('artifact_limit');
  }

  async function findMade(
    caller: ArtifactCaller,
    { key }: ArtifactCall,
  ): ReturnType<ArtifactService['findMade']> {
    const done = key === undefined ? null : await db.findCreatedArtifact(caller.user.id, key);
    return done ? reopen(caller, done) : undefined;
  }

  async function hasRoom(caller: ArtifactCaller, key?: string): Promise<boolean> {
    const { id } = caller.user;
    if ((await db.countArtifacts(id)) < settingsOf(caller).maxPerUser) {
      return true;
    }
    /** The artifact this call made before is already counted. */
    return key !== undefined && db.hasCreatedArtifact(id, key);
  }

  /** Stores an artifact that has passed the filters and gives it to the caller. */
  async function make(
    caller: ArtifactCaller,
    input: Omit<CreateArtifactInput, 'author' | 'origin' | 'callKey'>,
    call?: ArtifactCall,
  ): Outcome<ArtifactChange> {
    const { user } = caller;
    const origin = call?.origin ?? BY_PERSON;
    const created = await db.createArtifact(
      {
        ...input,
        author: user.id,
        origin,
        callKey: call?.key,
        build: builderFor(
          caller,
          input.kind,
          sourceLoader(caller, { signal: call?.signal }),
          call?.signal,
        ),
      },
      limitsOf(caller),
      reserver(caller),
    );
    if (!created.ok) {
      return failed(created.error, 0);
    }
    if (created.value.replayed) {
      return reopen(caller, created.value);
    }
    const { artifact } = created.value;
    try {
      await grantOwnership(user.id, artifact._id.toString());
    } catch (error) {
      /** With a key, a repeat may already have finished the job and given the artifact out. */
      if (call?.key === undefined) {
        await discard(artifact.artifactId).catch((cleanupError) =>
          logger.error('[exhibit] Unowned artifact left', getSafeErrorMetadata(cleanupError)),
        );
      }
      throw error;
    }
    return { ok: true, value: toDetail(created.value, OWNER_BITS) };
  }

  /** Files of a version: what the database holds at once, the rest to be loaded one by one. */
  async function collect(
    artifactId: string,
    files: readonly IArtifactFile[],
    config: AppConfig,
  ): Promise<{ inline: ArtifactFileInput[]; stored: ArtifactFileSource[] }> {
    const blobIds = files.map(({ blobId }) => blobId);
    const rows = await db.getArtifactBlobs(artifactId, blobIds);
    const blobs = new Map(rows.map((blob) => [blob._id.toString(), blob]));
    const inline: ArtifactFileInput[] = [];
    const stored: ArtifactFileSource[] = [];
    for (const { path, size, sha256, blobId } of files) {
      const blob = blobs.get(blobId.toString());
      if (!blob) {
        throw new Error('[exhibit] Content of a version is missing');
      }
      if (blob.content === undefined) {
        stored.push({ path, size, sha256, load: () => load(blob, config) });
      } else {
        inline.push({ path, content: blob.content });
      }
    }
    return { inline, stored };
  }

  async function copy(
    caller: ArtifactCaller,
    id: string,
    { version: number, title, key }: CopyInput,
    made?: ArtifactCall,
    admit?: (live: TArtifactLive) => Promise<ArtifactOutcome<unknown>>,
  ): Outcome<ArtifactChange> {
    const opened = await authorize(caller, id, 'content');
    if (!opened.ok) {
      return opened;
    }
    const { user, config } = caller;
    const { artifact } = opened.value;
    const call =
      made ??
      (key === undefined
        ? undefined
        : { key: JSON.stringify(['copy', user.id, id, number, key]), origin: BY_PERSON });
    const done = call?.key === undefined ? null : await db.findCreatedArtifact(user.id, call.key);
    if (done) {
      return reopen(caller, done);
    }
    const version = await db.getArtifactVersion(artifact, number);
    if (!version) {
      return fail('version_not_found');
    }
    if (artifact.records && !settingsOf(caller).records?.enabled) {
      return fail('records_disabled');
    }
    const admitted =
      !artifact.records && version.live && (await admit?.(readCalls(version.live.calls)));
    if (admitted && !admitted.ok) {
      return admitted;
    }
    if (!(await hasRoom(caller, call?.key))) {
      return fail('artifact_limit');
    }
    const { kind, description } = artifact;
    const name = title ?? artifact.title;
    const places = version.embeds?.map((embed) => embed.name) ?? [];
    const texts = [description, call?.origin.reason, version.live?.calls, ...places];
    try {
      const { files, toolchain, live, embeds } = version;
      const [{ inline, stored }, built] = await Promise.all([
        collect(id, files.filter(isSource), config),
        toolchain === undefined
          ? undefined
          : collect(
              id,
              files.filter((file) => !isSource(file)),
              config,
            ),
      ]);
      assertArtifactAllowed(config.filters, { names: [name], texts, files: inline });
      return await make(
        caller,
        {
          kind,
          description,
          title: name,
          entry: version.entry,
          files: [...inline, ...stored],
          ...(toolchain !== undefined &&
            built && { bundle: { toolchain, files: [...built.inline, ...built.stored] } }),
          /** Its files are the same, and so are the links in them. */
          ...(live && { live }),
          ...(embeds && { embeds }),
          ...(artifact.records && { records: true as const }),
          copiedFrom: { artifactId: id, number },
          screen: () => assertArtifactSourcesAllowed(config.filters, stored),
        },
        call,
      );
    } catch (error) {
      if (getContentFilterError(error)) {
        throw error;
      }
      /** The source can be deleted, or the version pruned, while its content is loaded. */
      const source = await db.getArtifact(id);
      if (!source) {
        return fail('not_found');
      }
      if (!(await db.getArtifactVersion(source, number))) {
        return fail('version_not_found');
      }
      throw error;
    }
  }

  /** What a copy was made from, for the person who made it and only while they may see it. */
  async function sourceOf(
    user: CapabilityUser,
    { author, copiedFrom }: LeanArtifact,
  ): Promise<TArtifactView['source']> {
    if (!copiedFrom || author.toString() !== user.id) {
      return undefined;
    }
    const source = await db.getArtifact(copiedFrom.artifactId);
    const isVisible = source && (await check(user, source._id.toString(), 'content')).ok;
    return isVisible ? { artifactId: source.artifactId, title: source.title } : undefined;
  }

  async function get({ user }: ArtifactCaller, id: string): Outcome<TArtifactView> {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const [access, version] = await Promise.all([
      check(user, artifact._id.toString(), 'metadata'),
      db.getArtifactVersion(artifact, artifact.currentVersion),
    ]);
    if (!access.ok) {
      return access;
    }
    const { permissions } = access;
    if ((permissions & PermissionBits.VIEW) === 0) {
      const author = artifact.author.toString();
      const owner = (await db.getUserNames([author])).get(author);
      /** Only management lets a caller without a grant this far. */
      const value: TArtifactView = {
        artifact: { ...toArtifact(artifact, permissions), managed: true },
        version: null,
      };
      return { ok: true, value: { ...value, ...(owner && { owner }) } };
    }
    /** A publish between the two reads can prune the version that was live in the first. */
    const [snapshot, isManager, source] = await Promise.all([
      version ? { artifact, version } : db.getArtifactSnapshot(id),
      !mayRemove(permissions) && manages(user),
      sourceOf(user, artifact),
    ]);
    if (!snapshot) {
      return fail('not_found');
    }
    const detail: TArtifactView = {
      ...toDetail(snapshot, permissions),
      ...(source && { source }),
    };
    return {
      ok: true,
      value: isManager ? { ...detail, artifact: { ...detail.artifact, managed: true } } : detail,
    };
  }

  async function update(
    caller: ArtifactCaller,
    id: string,
    input: UpdateInput,
  ): Outcome<TArtifact> {
    const opened = await authorize(caller, id, 'edit');
    if (!opened.ok) {
      return opened;
    }
    const { title, description } = input;
    assertArtifactAllowed(caller.config.filters, { names: [title], texts: [description] });
    const { permissions } = opened.value;
    const updated = await db.updateArtifact({ ...input, artifactId: id });
    return updated.ok
      ? { ok: true, value: toArtifact(updated.value, permissions) }
      : failed(updated.error, permissions);
  }

  async function exposure(caller: ArtifactCaller, id: string): Outcome<TArtifactExposure> {
    const opened = await authorize(caller, id, 'archive');
    if (!opened.ok) {
      return opened;
    }
    const { artifact, permissions } = opened.value;
    if (!deps.links.enabled()) {
      return { ok: true, value: { waiting: 'no' } };
    }
    /** A manager without a share grant may restore, but cannot learn who has a link. */
    if (!(permissions & PermissionBits.SHARE)) {
      return { ok: true, value: { waiting: 'maybe' } };
    }
    const [links, chat] = await Promise.all([
      deps.links.among([artifact]),
      deps.chats.waiting(artifact, caller.config),
    ]);
    return { ok: true, value: { waiting: links.has(id) ? 'yes' : chat } };
  }

  async function archive(
    caller: ArtifactCaller,
    id: string,
    archived: boolean,
  ): Outcome<TArtifact> {
    const opened = await authorize(caller, id, 'archive');
    if (!opened.ok) {
      return opened;
    }
    const artifact = await db.setArtifactArchived(id, archived);
    return artifact
      ? { ok: true, value: toArtifact(artifact, opened.value.permissions) }
      : fail('not_found');
  }

  async function remove(caller: ArtifactCaller, id: string): Outcome<null> {
    const opened = await authorize(caller, id, 'delete');
    if (!opened.ok) {
      return opened;
    }
    await discard(id);
    return { ok: true, value: null };
  }

  async function publish(
    caller: ArtifactCaller,
    id: string,
    input: PublishInput,
    call?: ArtifactCall,
  ): Outcome<ArtifactChange> {
    const opened = await authorize(caller, id, 'edit');
    if (!opened.ok) {
      return opened;
    }
    const { live, embeds: shown, ...rest } = input;
    const { title, label: newLabel, files } = rest;
    const { artifact, permissions } = opened.value;
    const embeds = shown && writeEmbeds(shown);
    if (artifact.records && (live || embeds?.length)) {
      return fail('invalid_request');
    }
    const kept = embeds
      ? (await db.getArtifactVersion(artifact, input.from ?? input.baseVersion))?.embeds
      : undefined;
    const isLive = Boolean(live) || hasLiveEmbed(changedEmbeds(embeds ?? [], kept));
    const refusal = isLive && refuseLive(caller, artifact.kind);
    if (refusal) {
      return refusal;
    }
    const refused = embeds && (await reviewEmbeds(caller, artifact.kind, embeds, kept));
    if (refused) {
      return refused;
    }
    const calls = live && writeCalls(live);
    const origin = call?.origin ?? BY_PERSON;
    const names = [title, newLabel];
    const places = embeds?.map(({ name }) => name) ?? [];
    const texts = [origin.reason, calls, ...places];
    assertArtifactAllowed(caller.config.filters, { names, texts, files });
    const load = sourceLoader(caller, { artifactId: id, signal: call?.signal });
    const published = await db.publishArtifact(
      {
        ...rest,
        calls,
        embeds,
        findLinks: linkFinder(load),
        artifactId: id,
        user: caller.user.id,
        origin,
        callKey: call?.key,
        build: builderFor(caller, artifact.kind, load, call?.signal),
      },
      limitsOf(caller),
      reserver(caller),
    );
    if (!published.ok) {
      return failed(published.error, permissions);
    }
    const { replayed } = published.value;
    const detail = toDetail(published.value, permissions);
    return { ok: true, value: { ...detail, ...(replayed && { replayed }) } };
  }

  async function listVersions(
    { user }: ArtifactCaller,
    id: string,
    input: VersionListInput,
  ): Outcome<TArtifactVersionList> {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const [access, page] = await Promise.all([
      check(user, artifact._id.toString(), 'content'),
      db.listArtifactVersions(artifact, input),
    ]);
    if (!access.ok) {
      return access;
    }
    const { versions, nextBefore } = page;
    return { ok: true, value: { data: versions.map(toVersionSummary), nextBefore } };
  }

  async function getVersion(
    { user }: ArtifactCaller,
    id: string,
    number?: number,
  ): Outcome<TArtifactDetail> {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const [access, version] = await Promise.all([
      check(user, artifact._id.toString(), 'content'),
      db.getArtifactVersion(artifact, number ?? artifact.currentVersion),
    ]);
    if (!access.ok) {
      return access;
    }
    if (version) {
      return { ok: true, value: toDetail({ artifact, version }, access.permissions) };
    }
    if (number !== undefined) {
      return fail('version_not_found');
    }
    /** A publish between the two reads can prune the version that was live in the first. */
    const snapshot = await db.getArtifactSnapshot(id);
    return snapshot
      ? { ok: true, value: toDetail(snapshot, access.permissions) }
      : fail('not_found');
  }

  async function label(
    caller: ArtifactCaller,
    id: string,
    number: number,
    value: string | null,
  ): Outcome<TArtifactVersion> {
    const opened = await authorize(caller, id, 'edit');
    if (!opened.ok) {
      return opened;
    }
    assertArtifactAllowed(caller.config.filters, { names: [value] });
    const labelled = await db.labelArtifactVersion(
      { artifactId: id, number, label: value },
      limitsOf(caller),
    );
    return labelled.ok
      ? { ok: true, value: toVersion(labelled.value) }
      : failed(labelled.error, opened.value.permissions);
  }

  /** Only for a version that the person can open, so that nobody fills the store with others. */
  async function report(
    caller: ArtifactCaller,
    id: string,
    number: number,
    { renderId, report: found }: ReportInput,
  ): Outcome<null> {
    const opened = await getVersion(caller, id, number);
    if (!opened.ok) {
      return opened;
    }
    const { retentionDays } = reportSettingsOf(caller.config);
    const { files, live } = opened.value.version;
    await db.saveArtifactReport({
      number,
      renderId,
      artifactId: id,
      user: caller.user.id,
      ...(found
        ? {
            report: live ? withoutWords(found, files) : found,
            source: 'viewer',
            expiresAt: new Date(Date.now() + retentionDays * DAY_MS),
          }
        : {
            report: { status: 'declined', errors: [], failedRequests: [], violations: [] },
            source: 'declined',
            expiresAt: new Date(Date.now() + DECLINE_MS),
          }),
    });
    return { ok: true, value: null };
  }

  async function markup(
    caller: ArtifactCaller,
    id: string,
    number: number,
    { size, marks }: TArtifactMarkup,
  ): Outcome<TSavedArtifactMarkup> {
    const opened = await getVersion(caller, id, number);
    if (!opened.ok) {
      return opened;
    }
    const { enabled, retentionDays } = markupSettingsOf(caller.config);
    if (!enabled) {
      return fail('markup_disabled');
    }
    const markupId = await db.saveArtifactMarkup({
      size,
      number,
      artifactId: id,
      user: caller.user.id,
      marks: opened.value.version.live ? withoutPageWords(marks) : marks,
      ...(retentionDays && { endsAt: new Date(Date.now() + retentionDays * DAY_MS) }),
    });
    return { ok: true, value: { markupId } };
  }

  async function findMarkup(
    { user, config }: ArtifactCaller,
    id: string,
    markupId: string,
  ): Promise<LeanArtifactMarkup | null> {
    const found = markupSettingsOf(config).enabled
      ? await db.getArtifactMarkup({ markupId, user: user.id })
      : null;
    return found?.artifactId === id ? found : null;
  }

  const findReport = (
    { user }: ArtifactCaller,
    id: string,
    number: number,
    ask: string,
  ): Promise<ArtifactAnswer> =>
    db.getArtifactAnswer({ artifactId: id, number, user: user.id, ask });

  async function getFile(
    { user, config }: ArtifactCaller,
    id: string,
    number: number,
    path: string,
  ): Outcome<ArtifactFile> {
    const snapshot = await db.getArtifactSnapshot(id, number);
    if (!snapshot) {
      return fail('not_found');
    }
    const file = snapshot.version.files.find((entry) => isSource(entry) && entry.path === path);
    const [access, blob] = await Promise.all([
      check(user, snapshot.artifact._id.toString(), 'content'),
      file ? db.getArtifactBlob(id, file.blobId) : null,
    ]);
    if (!access.ok) {
      return access;
    }
    if (!file || !blob) {
      return fail('not_found');
    }
    const read = () => load(blob, config);
    return { ok: true, value: { path, size: file.size, sha256: file.sha256, read } };
  }

  async function open(
    { user, config }: ArtifactCaller,
    id: string,
    operation: 'content' | 'edit',
    number?: number,
  ): Outcome<OpenArtifact> {
    const artifact = await db.getArtifact(id);
    if (!artifact) {
      return fail('not_found');
    }
    const resourceId = artifact._id.toString();
    const [access, granted, link, version] = await Promise.all([
      check(user, resourceId, operation),
      db.getArtifactAudience(resourceId),
      db.getArtifactLink(id),
      db.getArtifactVersion(artifact, number ?? artifact.currentVersion),
    ]);
    if (!access.ok) {
      return access;
    }
    /** A link to a fixed version shows no change; one that follows the newest shows each at once. */
    const audience: ArtifactAudience = link && link.version == null ? 'link' : granted;
    /** A publish between the two reads can prune the version that was live in the first. */
    const overtaken = version === null && number === undefined;
    const snapshot = overtaken ? await db.getArtifactSnapshot(id) : { artifact, version };
    if (!snapshot) {
      return fail('not_found');
    }
    const read = async (
      paths: readonly string[],
      signal?: AbortSignal,
    ): Promise<Map<string, Buffer>> => {
      const wanted = new Set(paths);
      const files =
        snapshot.version?.files.filter((file) => isSource(file) && wanted.has(file.path)) ?? [];
      const contents = await readFiles({ user, config }, id, files, signal);
      if (contents.size < files.length) {
        throw new Error('[exhibit] Content of a version is missing');
      }
      return contents;
    };
    return {
      ok: true,
      value: {
        read,
        audience,
        artifact: toArtifact(snapshot.artifact, access.permissions),
        version: snapshot.version && toVersion(snapshot.version),
      },
    };
  }

  return {
    get,
    list,
    open,
    copy,
    label,
    create,
    findMade,
    update,
    remove,
    report,
    markup,
    findMarkup,
    notes: createArtifactNotes({ db, check }),
    records: createArtifactRecords({ db, authorize }),
    findReport,
    exposure,
    archive,
    publish,
    getFile,
    getVersion,
    listVersions,
  };
}
