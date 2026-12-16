import { createHash } from 'crypto';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { ProjectFileRecord, ProjectFileRef } from '@librechat/data-schemas';
import type { TChatProjectFile, TFile } from 'librechat-data-provider';
export type { ProjectFileRecord } from '@librechat/data-schemas';

export type CanonicalProjectResource = {
  file_id: string;
  identity: string;
  version: string;
} & ({ availability: 'ready'; file: TFile } | { availability: 'unavailable' });

/** Canonical lookup; metadata snapshots omit bodies, while active policy selects full records.
 *  `files` names each file with the person who added it and comes from a project the user was just
 *  let into (`projectFileRefs`), never from the request. */
export type GetProjectFiles = (options: {
  files: readonly ProjectFileRef[];
  tenantId?: string | null;
  includeContent?: boolean;
}) => Promise<ReadonlyArray<ProjectFileRecord> | null>;

/** Project resources are restricted to unscoped message attachments of whoever added them. */
export function getChatProjectFileAvailability(
  file:
    | {
        embedded?: boolean;
        metadata?: { searchDestination?: boolean };
        context?: string;
        expiredAt?: Date | number | string | null;
      }
    | null
    | undefined,
): 'ready' | 'unavailable' {
  if (
    !file ||
    (file.embedded !== true && file.metadata?.searchDestination !== true) ||
    file.context !== FileContext.message_attachment
  ) {
    return 'unavailable';
  }

  if (file.expiredAt != null) {
    const expiry =
      file.expiredAt instanceof Date ? file.expiredAt.getTime() : Number(file.expiredAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      return 'unavailable';
    }
  }

  return 'ready';
}

interface ProjectFilesLookup {
  /** The project's files, through `projectFileRefs`. */
  files: readonly ProjectFileRef[];
  tenantId?: string;
  getProjectFiles: GetProjectFiles;
}

async function loadProjectFiles({
  files,
  tenantId,
  getProjectFiles,
  includeContent = false,
}: ProjectFilesLookup & { includeContent?: boolean }): Promise<Map<string, ProjectFileRecord>> {
  if (files.length === 0) {
    return new Map();
  }
  const records = await getProjectFiles({ files, tenantId, includeContent });
  return new Map((records ?? []).map((file) => [file.file_id, file]));
}

function canonicalResourceVersion(
  file: ProjectFileRecord,
  identity: string,
  availability: 'ready' | 'unavailable',
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        identity,
        file_id: file.file_id,
        availability,
        embedded: file.embedded ?? null,
        searchDestination: file.metadata?.searchDestination ?? null,
        ...(file.metadata?.routingMimeType !== undefined
          ? { routingMimeType: file.metadata.routingMimeType }
          : {}),
        context: file.context ?? null,
        expiredAt: file.expiredAt?.toISOString() ?? null,
        createdAt: file.createdAt?.toISOString() ?? null,
        updatedAt: file.updatedAt?.toISOString() ?? null,
        previewRevision: file.previewRevision ?? null,
        status: file.status ?? null,
        bytes: file.bytes,
        filename: file.filename,
        type: file.type,
      }),
    )
    .digest('hex');
}

export function toCanonicalProjectResource(file: ProjectFileRecord): CanonicalProjectResource {
  if (file._id == null) {
    throw new Error('Project file identity unavailable');
  }
  const identity = file._id.toString();
  const availability = getChatProjectFileAvailability(file);
  const version = canonicalResourceVersion(file, identity, availability);
  if (availability === 'ready') {
    return { file_id: file.file_id, identity, availability, version, file: toRuntimeFile(file) };
  }
  return { file_id: file.file_id, identity, availability, version };
}

export async function resolveChatProjectResources(
  params: ProjectFilesLookup,
): Promise<CanonicalProjectResource[]> {
  const byId = await loadProjectFiles(params);
  return params.files.map(({ file_id }) => {
    const file = byId.get(file_id);
    return file == null
      ? { file_id, identity: 'missing', availability: 'unavailable', version: 'missing' }
      : toCanonicalProjectResource(file);
  });
}

export async function resolveChatProjectPolicyFiles(
  params: ProjectFilesLookup,
): Promise<ProjectFileRecord[]> {
  const byId = await loadProjectFiles({ ...params, includeContent: true });
  return params.files
    .map(({ file_id }) => byId.get(file_id))
    .filter((file): file is ProjectFileRecord => getChatProjectFileAvailability(file) === 'ready');
}

/**
 * The stored file a project refers to as `fileId`, with its text, or `null` when the project does
 * not refer to it or its file is gone. Nothing outside the project is looked up.
 */
export async function findChatProjectFile({
  fileId,
  ...params
}: ProjectFilesLookup & { fileId: string }): Promise<ProjectFileRecord | null> {
  const files = params.files.filter((ref) => ref.file_id === fileId);
  const [file] = await resolveChatProjectPolicyFiles({ ...params, files });
  return file ?? null;
}

type RuntimeFileSource = {
  file_id: string;
  filename: string;
  filepath: string;
  object: 'file';
  type: string;
  bytes: number;
  usage: number;
  user: string | { toString(): string };
  tenantId?: string;
  embedded?: boolean;
  metadata?: { searchDestination?: boolean; routingMimeType?: string };
  source?: string;
  storageKey?: string;
  storageRegion?: string;
};

const storageSources = new Set<string>(Object.values(FileSources));

function isStorageSource(value: string): value is FileSources {
  return storageSources.has(value);
}

export function toRuntimeFile(file: RuntimeFileSource): TFile {
  const source = file.source;
  if (source != null && !isStorageSource(source)) {
    throw new Error('Invalid project file storage source');
  }
  return {
    file_id: file.file_id,
    filename: file.filename,
    filepath: file.filepath,
    object: file.object,
    type: file.type,
    bytes: file.bytes,
    usage: file.usage,
    embedded: file.embedded === true,
    ...(file.metadata?.searchDestination !== undefined ||
    file.metadata?.routingMimeType !== undefined
      ? {
          metadata: {
            ...(file.metadata.searchDestination !== undefined
              ? { searchDestination: file.metadata.searchDestination }
              : {}),
            ...(file.metadata.routingMimeType !== undefined
              ? { routingMimeType: file.metadata.routingMimeType }
              : {}),
          },
        }
      : {}),
    ...(source != null ? { source } : {}),
    ...(file.storageKey != null ? { storageKey: file.storageKey } : {}),
    ...(file.storageRegion != null ? { storageRegion: file.storageRegion } : {}),
    context: FileContext.message_attachment,
    user: typeof file.user === 'string' ? file.user : file.user.toString(),
    ...(file.tenantId != null ? { tenantId: file.tenantId } : {}),
  };
}

/**
 * Resolve resources for Agent runtime. Only currently eligible canonical files are returned,
 * deduplicated and with extracted text omitted. Callers must still intersect these files with
 * the selected Agent's already-enabled file-search capability.
 */
export async function resolveChatProjectFiles(
  params: ProjectFilesLookup & { resources?: readonly CanonicalProjectResource[] },
): Promise<TFile[]> {
  const resources = params.resources ?? (await resolveChatProjectResources(params));
  const files: TFile[] = [];
  for (const resource of resources) {
    if (resource.availability === 'ready') {
      files.push(resource.file);
    }
  }
  return files;
}

/**
 * Build the HTTP-safe project file view. Unlike runtime resolution, this retains an unavailable
 * placeholder for every stored ID so deleted, expired, or otherwise ineligible references are
 * visible without disclosing another owner's metadata.
 */
export async function listChatProjectFileViews(
  params: ProjectFilesLookup,
): Promise<TChatProjectFile[]> {
  const byId = await loadProjectFiles(params);
  return params.files.map(({ file_id }) => {
    const file = byId.get(file_id);
    let createdAt: string | undefined;
    if (file?.createdAt instanceof Date) {
      createdAt = file.createdAt.toISOString();
    } else if (typeof file?.createdAt === 'string') {
      createdAt = file.createdAt;
    }
    return {
      file_id,
      ...(file
        ? {
            ...(typeof file.filename === 'string' ? { filename: file.filename } : {}),
            ...(typeof file.type === 'string' ? { type: file.type } : {}),
            ...(typeof file.bytes === 'number' ? { bytes: file.bytes } : {}),
            ...(createdAt != null ? { createdAt } : {}),
          }
        : {}),
      availability: getChatProjectFileAvailability(file),
    };
  });
}
