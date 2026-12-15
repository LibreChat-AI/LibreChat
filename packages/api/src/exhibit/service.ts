import {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
  EXHIBITS_CONFIG_KEY,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type {
  TArtifactVersionList,
  TArtifactVersion,
  TArtifactDetail,
  TExhibitsConfig,
  TArtifactError,
  TArtifactList,
  TArtifactView,
  TArtifact,
} from 'librechat-data-provider';
import type {
  ArtifactFailure,
  ArtifactLimits,
  LeanArtifact,
  AllMethods,
  AppConfig,
} from '@librechat/data-schemas';
import type { VersionListInput, PublishInput, CreateInput, UpdateInput, ListInput } from './input';
import type { ArtifactOperation, CheckArtifactAccess } from './access';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { ArtifactStore } from './store';
import { toArtifact, toDetail, toVersion, toVersionSummary } from './view';
import { getSafeErrorMetadata } from '~/utils/errors';
import { assertArtifactAllowed } from './filter';

const MB = 1024 * 1024;
const OWNER_BITS =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

/** Who is asking, and the configuration that applies to them. */
export interface ArtifactCaller {
  user: CapabilityUser;
  config: AppConfig;
}

export type ArtifactFailed = { ok: false; error: TArtifactError['error'] };
export type ArtifactOutcome<T> = { ok: true; value: T } | ArtifactFailed;

export interface ArtifactFile {
  path: string;
  size: number;
  sha256: string;
  /** Loads the content. Separate, so an unchanged file costs no storage request. */
  read: () => Promise<Buffer>;
}

export interface ArtifactServiceDeps {
  db: Pick<
    AllMethods,
    | 'getArtifact'
    | 'listArtifacts'
    | 'purgeArtifact'
    | 'countArtifacts'
    | 'createArtifact'
    | 'updateArtifact'
    | 'publishArtifact'
    | 'getArtifactBlob'
    | 'tombstoneArtifact'
    | 'getUserPrincipals'
    | 'getArtifactVersion'
    | 'getArtifactSnapshot'
    | 'setArtifactArchived'
    | 'labelArtifactVersion'
    | 'listArtifactVersions'
    | 'findAccessibleResources'
    | 'getEffectivePermissionsForResources'
  >;
  store: Pick<ArtifactStore, 'createReserver' | 'read'>;
  check: CheckArtifactAccess;
  grantPermission: (grant: {
    principalType: PrincipalType;
    principalId: string;
    resourceType: ResourceType;
    resourceId: string;
    accessRoleId: AccessRoleIds;
    grantedBy: string;
  }) => Promise<unknown>;
  logger: { error: (...args: unknown[]) => void };
}

type Outcome<T> = Promise<ArtifactOutcome<T>>;

export interface ArtifactService {
  list: (caller: ArtifactCaller, input: ListInput) => Promise<TArtifactList>;
  create: (caller: ArtifactCaller, input: CreateInput) => Outcome<TArtifactDetail>;
  get: (caller: ArtifactCaller, id: string) => Outcome<TArtifactView>;
  update: (caller: ArtifactCaller, id: string, input: UpdateInput) => Outcome<TArtifact>;
  archive: (caller: ArtifactCaller, id: string, archived: boolean) => Outcome<TArtifact>;
  remove: (caller: ArtifactCaller, id: string) => Outcome<null>;
  publish: (caller: ArtifactCaller, id: string, input: PublishInput) => Outcome<TArtifactDetail>;
  listVersions: (
    caller: ArtifactCaller,
    id: string,
    input: VersionListInput,
  ) => Outcome<TArtifactVersionList>;
  getVersion: (caller: ArtifactCaller, id: string, number: number) => Outcome<TArtifactDetail>;
  label: (
    caller: ArtifactCaller,
    id: string,
    number: number,
    label: string | null,
  ) => Outcome<TArtifactVersion>;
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

const settingsOf = ({ config }: ArtifactCaller): TExhibitsConfig =>
  config[EXHIBITS_CONFIG_KEY] ?? exhibitsConfigSchema.parse({});

function limitsOf(caller: ArtifactCaller): ArtifactLimits {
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

  async function open(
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

  async function list({ user }: ArtifactCaller, input: ListInput): Promise<TArtifactList> {
    const { scope, ...page } = input;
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
      ...(scope === 'mine' ? { author: user.id } : { excludeAuthor: user.id }),
    });
    const permissions = await db.getEffectivePermissionsForResources(
      principals,
      ResourceType.ARTIFACT,
      artifacts.map(({ _id }) => _id),
    );
    return {
      data: artifacts.map((row) => toArtifact(row, permissions.get(row._id.toString()) ?? 0)),
      nextCursor,
    };
  }

  async function create(caller: ArtifactCaller, input: CreateInput): Outcome<TArtifactDetail> {
    const { user, config } = caller;
    const { title, description, files } = input;
    assertArtifactAllowed(config.filters, { names: [title], description, files });
    if ((await db.countArtifacts(user.id)) >= settingsOf(caller).maxPerUser) {
      return fail('artifact_limit');
    }
    const created = await db.createArtifact(
      { ...input, author: user.id },
      limitsOf(caller),
      reserver(caller),
    );
    if (!created.ok) {
      return failed(created.error, 0);
    }
    const { artifact } = created.value;
    try {
      await deps.grantPermission({
        principalType: PrincipalType.USER,
        principalId: user.id,
        resourceType: ResourceType.ARTIFACT,
        resourceId: artifact._id.toString(),
        accessRoleId: AccessRoleIds.ARTIFACT_OWNER,
        grantedBy: user.id,
      });
    } catch (error) {
      await discard(artifact.artifactId).catch((cleanupError) =>
        logger.error('[exhibit] Unowned artifact left', getSafeErrorMetadata(cleanupError)),
      );
      throw error;
    }
    return { ok: true, value: toDetail(created.value, OWNER_BITS) };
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
      return { ok: true, value: { artifact: toArtifact(artifact, permissions), version: null } };
    }
    /** A publish between the two reads can prune the version that was live in the first. */
    const snapshot = version ? { artifact, version } : await db.getArtifactSnapshot(id);
    return snapshot ? { ok: true, value: toDetail(snapshot, permissions) } : fail('not_found');
  }

  async function update(
    caller: ArtifactCaller,
    id: string,
    input: UpdateInput,
  ): Outcome<TArtifact> {
    const opened = await open(caller, id, 'edit');
    if (!opened.ok) {
      return opened;
    }
    const { title, description } = input;
    assertArtifactAllowed(caller.config.filters, { names: [title], description });
    const { permissions } = opened.value;
    const updated = await db.updateArtifact({ ...input, artifactId: id });
    return updated.ok
      ? { ok: true, value: toArtifact(updated.value, permissions) }
      : failed(updated.error, permissions);
  }

  async function archive(
    caller: ArtifactCaller,
    id: string,
    archived: boolean,
  ): Outcome<TArtifact> {
    const opened = await open(caller, id, 'archive');
    if (!opened.ok) {
      return opened;
    }
    const artifact = await db.setArtifactArchived(id, archived);
    return artifact
      ? { ok: true, value: toArtifact(artifact, opened.value.permissions) }
      : fail('not_found');
  }

  async function remove(caller: ArtifactCaller, id: string): Outcome<null> {
    const opened = await open(caller, id, 'delete');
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
  ): Outcome<TArtifactDetail> {
    const opened = await open(caller, id, 'edit');
    if (!opened.ok) {
      return opened;
    }
    const { title, label: newLabel, files } = input;
    assertArtifactAllowed(caller.config.filters, { names: [title, newLabel], files });
    const { permissions } = opened.value;
    const published = await db.publishArtifact(
      { ...input, artifactId: id, user: caller.user.id },
      limitsOf(caller),
      reserver(caller),
    );
    return published.ok
      ? { ok: true, value: toDetail(published.value, permissions) }
      : failed(published.error, permissions);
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
    number: number,
  ): Outcome<TArtifactDetail> {
    const snapshot = await db.getArtifactSnapshot(id, number);
    if (!snapshot) {
      return fail('not_found');
    }
    const access = await check(user, snapshot.artifact._id.toString(), 'content');
    return access.ok ? { ok: true, value: toDetail(snapshot, access.permissions) } : access;
  }

  async function label(
    caller: ArtifactCaller,
    id: string,
    number: number,
    value: string | null,
  ): Outcome<TArtifactVersion> {
    const opened = await open(caller, id, 'edit');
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
    const file = snapshot.version.files.find((entry) => entry.path === path);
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
    const { content, storage, tenantId } = blob;
    const read = async (): Promise<Buffer> => {
      if (content !== undefined) {
        return Buffer.from(content);
      }
      if (!storage) {
        throw new Error('[exhibit] Content has no location');
      }
      return store.read({ storage, tenantId }, config);
    };
    return { ok: true, value: { path, size: file.size, sha256: file.sha256, read } };
  }

  return {
    get,
    list,
    label,
    create,
    update,
    remove,
    archive,
    publish,
    getFile,
    getVersion,
    listVersions,
  };
}
