import path from 'node:path';
import { ref } from 'firebase/storage';
import { Readable } from 'node:stream';
import {
  FileContext,
  FileSources,
  isUUID,
  mapModelToAzureConfig,
  checkOpenAIStorage,
} from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { ArchiveFileKey } from 'librechat-data-provider';
import type { ContainerClient } from '@azure/storage-blob';
import type { FirebaseStorage } from 'firebase/storage';
import type { NextFunction, Response } from 'express';
import type { FileStorageDeletionObserver } from './dispatch';
import { extractAzureBlobPath } from '~/storage/ownedBlobDelete';
import { withoutOpenAIVariables } from '~/endpoints/environment';
import { isEnabled, isUserProvided } from '~/utils/common';
import { createSSRFSafeFetchOptions } from '~/auth/agent';
import { disposeCodeApiUploadSource } from '~/utils/code';
import { assertPathSegment } from '~/storage/validation';
import { getSafeErrorMetadata } from '~/utils/errors';
import { validateEndpointURL } from '~/auth/domain';
import { constructAzureURL } from '~/utils/azure';
import { pipeToResponse } from '~/utils/streams';
import { resolveHeaders } from '~/utils/env';

export class ArchivedFileUnavailableError extends Error {
  readonly status = 403 as const;
  constructor() {
    super('Archived file storage is unavailable');
    this.name = 'ArchivedFileUnavailableError';
  }
}

type ArchivedFile = {
  source?: string;
  file_id: string;
  filepath?: string;
  storageKey?: string | null;
  storageRegion?: string | null;
  tenantId?: string | null;
  model?: string | null;
  type?: string;
  context?: string | null;
  user?: { toString(): string } | string | null;
};

type Connection = Pick<
  ReturnType<typeof withoutOpenAIVariables>,
  'fetch' | 'organization' | 'project'
> & {
  apiKey: string;
  baseURL: string;
  defaultHeaders?: Record<string, string>;
  defaultQuery?: Record<string, string>;
  /** Set for a user-provided base URL; the client must use it instead of its own transport. */
  fetchOptions?: ReturnType<typeof createSSRFSafeFetchOptions>;
};

type Dependencies = {
  env: NodeJS.ProcessEnv;
  getUserKeyValues: (scope: {
    userId: string;
    name: string;
    activeOnly: true;
  }) => Promise<{ apiKey?: string; baseURL?: string }>;
};

type Request = { user: Partial<IUser> & { id: string }; config?: AppConfig };
type CopySource =
  | FileSources.local
  | FileSources.s3
  | FileSources.cloudfront
  | FileSources.firebase
  | FileSources.azure_blob;

type ImageStorage = {
  parseS3Key: (key: string) => {
    basePath: string;
    userId: string;
    fileName: string;
    tenantId?: string;
    storageRegion?: string;
    useInlinePath?: boolean;
  } | null;
  initializeCloudFront: (config: NonNullable<AppConfig['cloudfront']>) => boolean;
  getCloudFrontConfig: () => {
    domain: string;
    storageRegion?: string;
    includeRegionInPath?: boolean;
  } | null;
  getFirebaseStorage: () => FirebaseStorage | null;
  getAzureContainerClient: () => Promise<Pick<ContainerClient, 'url' | 'containerName'> | null>;
};

type ImageCopy = {
  source: CopySource;
  filepath: string;
  storageKey?: string;
};

function assertOwner(req: Request, file: ArchivedFile): void {
  if (
    !req.user.id ||
    file.user?.toString() !== req.user.id ||
    (file.tenantId != null && file.tenantId.toString() !== req.user.tenantId?.toString()) ||
    !/^[A-Za-z0-9_-]{1,512}$/.test(file.file_id) ||
    (file.source !== FileSources.openai && file.source !== FileSources.azure)
  ) {
    throw new ArchivedFileUnavailableError();
  }
}

function httpURL(value: string): URL | undefined {
  const url = new URL(value);
  if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url;
}

function pathBelow(url: URL, base: URL, suffix = ''): string | undefined {
  const prefix = `${base.pathname.replace(/\/+$/, '')}/${suffix}`;
  if (url.origin === base.origin && url.pathname.startsWith(prefix)) {
    return decodeURIComponent(url.pathname.slice(prefix.length));
  }
}

/** The converted upload used a fresh UUID, not the provider's file ID. */
function isImageName(name: string): boolean {
  assertPathSegment('image name', name);
  return (
    name.slice(36, 38) === '__' && name.length > 38 && isUUID.safeParse(name.slice(0, 36)).success
  );
}

function isImageKey(key: string, owner: string): boolean {
  const [base, user, name, extra] = key.split('/');
  return base === 'images' && user === owner && extra === undefined && !!name && isImageName(name);
}

/** Bind old signed and unsigned URLs to the current bucket without re-signing them. */
function getS3ImageKey(url: URL, env: NodeJS.ProcessEnv): string | undefined {
  const { AWS_BUCKET_NAME: bucket, AWS_REGION: region, AWS_ENDPOINT_URL: endpoint } = env;
  if (!bucket || !region) return;
  if (endpoint) {
    const base = httpURL(endpoint);
    if (!base) return;
    const key = pathBelow(url, base, `${encodeURIComponent(bucket)}/`);
    if (key !== undefined || isEnabled(env.AWS_FORCE_PATH_STYLE)) return key;
    base.hostname = `${bucket}.${base.hostname}`;
    return pathBelow(url, base);
  }
  const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  const hosts = [`s3.${region}.${domain}`, `s3-${region}.${domain}`];
  if (region === 'us-east-1') hosts.push('s3.amazonaws.com');
  for (const host of hosts) {
    const key =
      pathBelow(url, new URL(`https://${bucket}.${host}`)) ??
      pathBelow(url, new URL(`https://${host}`), `${encodeURIComponent(bucket)}/`);
    if (key !== undefined) return key;
  }
}

/** A converted upload replaced the Files URL. Rebuild the target from configured storage. */
async function getImageCopy(
  req: Request,
  file: ArchivedFile,
  deps: Dependencies & ImageStorage,
  operation: 'read' | 'delete',
): Promise<ImageCopy | undefined> {
  const {
    config,
    user: { id: owner },
  } = req;
  const { filepath, storageKey, storageRegion, context, type } = file;
  if (context !== FileContext.assistants || !type?.startsWith('image/') || !filepath) return;
  const hasKey = storageKey != null || storageRegion != null;
  try {
    assertPathSegment('file owner', owner);
    if (filepath.startsWith('/images/')) {
      const prefix = `/images/${owner}/`;
      if (
        hasKey ||
        /[?#]/.test(filepath) ||
        !filepath.startsWith(prefix) ||
        !isImageName(decodeURIComponent(filepath.slice(prefix.length)))
      )
        return;
      const paths = config?.paths;
      // The local reader and deleter root the same URL under imageOutput and publicPath respectively.
      if (
        paths?.publicPath &&
        paths.imageOutput &&
        path.resolve(paths.publicPath, 'images') === path.resolve(paths.imageOutput)
      ) {
        return { source: FileSources.local, filepath };
      }
      return;
    }
    const url = httpURL(filepath);
    if (!url || url.hash || !config) return;

    const { env } = deps;
    if (env.AWS_BUCKET_NAME && env.AWS_REGION) {
      const running = deps.getCloudFrontConfig();
      const cdn = running ?? config.cloudfront;
      const base = cdn?.domain ? httpURL(cdn.domain) : undefined;
      const cdnKey = base && pathBelow(url, base);
      const s3Key = getS3ImageKey(url, env);
      if (cdnKey != null || s3Key != null) {
        // Never guess which copy to remove when the storage origins overlap.
        if (cdnKey != null && s3Key != null) return;
        const key = cdnKey ?? s3Key;
        const parsed = key && !key.startsWith('/') && deps.parseS3Key(key);
        const region = cdn?.storageRegion ?? env.AWS_REGION;
        if (
          !key ||
          !parsed ||
          parsed.basePath !== 'images' ||
          parsed.userId !== owner ||
          (parsed.tenantId ?? null) !== (file.tenantId?.toString() ?? null) ||
          (storageRegion != null && storageRegion !== parsed.storageRegion) ||
          (storageKey != null && storageKey !== key) ||
          !isImageName(parsed.fileName)
        ) {
          return;
        }
        if (cdnKey != null) {
          // Reads use the recorded key layout; deletion needs a verified local origin.
          if (
            operation === 'delete' &&
            (parsed.storageRegion ? parsed.storageRegion !== region : cdn?.includeRegionInPath)
          ) {
            return;
          }
          if (!running && (!config.cloudfront || !deps.initializeCloudFront(config.cloudfront))) {
            return;
          }
          return { source: FileSources.cloudfront, filepath: key, storageKey: key };
        }
        if (!parsed.useInlinePath && !parsed.storageRegion) {
          return { source: FileSources.s3, filepath: key, storageKey: key };
        }
        return;
      }
    }

    if (hasKey) return;
    if (url.origin === 'https://firebasestorage.googleapis.com') {
      const storage = deps.getFirebaseStorage();
      if (!storage) return;
      const bucket = ref(storage).bucket;
      const base = new URL(`/v0/b/${encodeURIComponent(bucket)}/o/`, url.origin);
      const key = pathBelow(url, base);
      if (!key || !isImageKey(key, owner)) return;
      const target = new URL(encodeURIComponent(key), base);
      target.searchParams.set('alt', 'media');
      const token = url.searchParams.get('token');
      if (token) target.searchParams.set('token', token);
      return { source: FileSources.firebase, filepath: target.href };
    }
    if (env.AZURE_STORAGE_CONNECTION_STRING || env.AZURE_STORAGE_ACCOUNT_NAME) {
      const container = await deps.getAzureContainerClient();
      const base = container && httpURL(container.url);
      if (!container || !base) return;
      const key = pathBelow(url, base);
      if (!key || !isImageKey(key, owner)) return;
      const target = `${base.origin}${base.pathname.replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;
      if (extractAzureBlobPath(target, container.containerName) === key) {
        return { source: FileSources.azure_blob, filepath: target };
      }
    }
  } catch {
    // Invalid recorded paths or unusable storage configuration cannot authorize a copy.
  }
}

/** The stored Files path verifies the configured resource; it is never a transport URL. */
function matchesStoredFile(
  baseURL: string,
  file: ArchivedFile,
  userId: string,
  hasCopy: boolean,
): boolean {
  try {
    const base = new URL(baseURL);
    if (
      !['https:', 'http:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      return false;
    }
    if (hasCopy) return true;
    // A provider URL never carried metadata for a second object.
    if (file.storageKey != null || file.storageRegion != null) return false;
    const stored = httpURL(file.filepath ?? '');
    if (base.origin !== stored?.origin) return false;
    const prefix = base.pathname.replace(/\/+$/, '');
    const matches = (filesPath: string): boolean => {
      const outputPath = `${filesPath}${userId}/${file.file_id}`;
      return (
        stored.pathname === `${filesPath}${file.file_id}` ||
        stored.pathname === outputPath ||
        stored.pathname.startsWith(`${outputPath}/`)
      );
    };
    // Older writers appended `/files/` even when the provider base ended in `/`.
    return matches(`${prefix}/files/`) || matches(`${prefix}//files/`);
  } catch {
    return false;
  }
}

function archiveCredentials(env: NodeJS.ProcessEnv, azure: boolean) {
  const name: ArchiveFileKey['name'] = azure ? 'azureAssistants' : 'assistants';
  const apiKey = azure ? env.AZURE_ASSISTANTS_API_KEY : env.ASSISTANTS_API_KEY;
  const baseURL = azure ? env.AZURE_ASSISTANTS_BASE_URL : env.ASSISTANTS_BASE_URL;
  return { name, apiKey, baseURL };
}

/** Expose only the credential slots needed by the signed-in settings dialog. */
export function getArchiveFileKeys(env: NodeJS.ProcessEnv): ArchiveFileKey[] | undefined {
  const keys: ArchiveFileKey[] = [];
  for (const azure of [false, true]) {
    const { name, apiKey, baseURL } = archiveCredentials(env, azure);
    if (isUserProvided(apiKey) && (!azure || baseURL)) {
      keys.push({ name, userProvideURL: isUserProvided(baseURL) });
    }
  }
  return keys.length ? keys : undefined;
}

async function resolveArchivedFileConnection(
  req: Request,
  file: ArchivedFile,
  deps: Dependencies,
  hasCopy: boolean,
): Promise<Connection> {
  const userId = req.user.id;
  const azure = file.source === FileSources.azure;
  const config = req.config?.endpoints?.azureOpenAI;
  if (azure && file.model && config?.modelGroupMap?.[file.model] && config.groupMap) {
    const {
      azureOptions,
      baseURL: template,
      headers,
    } = mapModelToAzureConfig({
      modelName: file.model,
      modelGroupMap: config.modelGroupMap,
      groupMap: config.groupMap,
    });
    const baseURL = constructAzureURL({
      baseURL: template ?? 'https://${INSTANCE_NAME}.openai.azure.com/openai',
      azureOptions,
    });
    const { azureOpenAIApiKey: apiKey, azureOpenAIApiVersion: version } = azureOptions;
    if (
      apiKey &&
      !isUserProvided(apiKey) &&
      version &&
      matchesStoredFile(baseURL, file, userId, hasCopy)
    ) {
      return {
        apiKey,
        baseURL,
        defaultQuery: { 'api-version': version },
        defaultHeaders: {
          ...resolveHeaders({ headers, user: req.user, stripUnresolved: true }),
          'api-key': apiKey,
        },
      };
    }
  }

  // Older provider files may belong to a different project or proxy than ordinary chat.
  const credentials = archiveCredentials(deps.env, azure);
  let { apiKey, baseURL } = credentials;
  const userProvidesKey = isUserProvided(apiKey);
  const userProvidesURL = isUserProvided(baseURL);
  if (userProvidesURL && !userProvidesKey) {
    throw new ArchivedFileUnavailableError();
  }
  if (userProvidesKey) {
    const values = await deps.getUserKeyValues({
      userId,
      name: credentials.name,
      activeOnly: true,
    });
    apiKey = values.apiKey;
    if (userProvidesURL) baseURL = values.baseURL;
  }
  if (!azure && !userProvidesURL) baseURL ||= 'https://api.openai.com/v1';
  if (
    !apiKey ||
    isUserProvided(apiKey) ||
    !baseURL ||
    !matchesStoredFile(baseURL, file, userId, hasCopy && !userProvidesURL)
  ) {
    throw new ArchivedFileUnavailableError();
  }
  if (userProvidesURL) {
    const allowed = req.config?.endpoints?.allowedAddresses;
    await validateEndpointURL(baseURL, azure ? FileSources.azure : FileSources.openai, allowed);
    const fetchOptions = createSSRFSafeFetchOptions(baseURL, allowed);
    const { fetch, project, organization } = withoutOpenAIVariables(
      {},
      { authorization: `Bearer ${apiKey}` },
      deps.env.OPENAI_CUSTOM_HEADERS,
    );
    return { apiKey, baseURL, fetchOptions, organization, project, ...(fetch && { fetch }) };
  }
  return { apiKey, baseURL };
}

/** For authorized, persisted provider files only. No provider thread or assistant is needed. */
async function getConnection(
  req: Request,
  file: ArchivedFile,
  deps: Dependencies,
  hasCopy: boolean,
): Promise<Connection> {
  try {
    return await resolveArchivedFileConnection(req, file, deps, hasCopy);
  } catch (error) {
    if (error instanceof ArchivedFileUnavailableError) throw error;
    throw new ArchivedFileUnavailableError();
  }
}

type ArchiveClient = {
  files: {
    delete: (id: string) => Promise<{ deleted: boolean }>;
    content: (
      id: string,
    ) => Promise<{ body: Parameters<typeof Readable.fromWeb>[0] | Readable | null }>;
  };
};

type Adapters = Record<
  CopySource,
  {
    deleteFile: (req: Request, file: ArchivedFile & ImageCopy) => Promise<void>;
    getDownloadStream: (req: Request, path: string) => Promise<Readable>;
  }
>;

/** Only authorized, persisted archive records may be passed to these handlers. */
export function createArchiveFileHandlers(
  deps: Dependencies &
    ImageStorage & {
      createClient: (connection: Connection) => ArchiveClient;
      adapters: Adapters;
    },
): {
  deleteOpenAIFile: (
    req: Request,
    file: ArchivedFile,
    client?: unknown,
    onDelete?: FileStorageDeletionObserver,
  ) => Promise<void>;
  getOpenAIFileStream: (req: Request, file: ArchivedFile) => Promise<Readable | null>;
} {
  return {
    async deleteOpenAIFile(req, file, _client, onDelete) {
      assertOwner(req, file);
      const copy = await getImageCopy(req, file, deps, 'delete');
      const client = deps.createClient(await getConnection(req, file, deps, !!copy));
      onDelete?.();
      if (copy) {
        try {
          await deps.adapters[copy.source].deleteFile(req, {
            ...file,
            ...copy,
            storageKey: copy.storageKey,
          });
        } catch (error) {
          // The outer coordinator treats missing errors as success for the whole file.
          throw new Error('Archived image deletion failed', { cause: error });
        }
        // Preserve the deletion claim if the remaining provider delete is rejected.
        onDelete?.('confirmed');
      }
      let result: { deleted: boolean };
      try {
        result = await client.files.delete(file.file_id);
      } catch (error) {
        // A 404 can mean that the configured key now selects a different project.
        if (
          typeof error === 'object' &&
          error !== null &&
          'status' in error &&
          error.status === 404
        ) {
          throw new ArchivedFileUnavailableError();
        }
        throw new Error('Archived provider deletion failed', { cause: error });
      }
      if (!result.deleted) throw new Error('Provider did not confirm file deletion');
    },
    async getOpenAIFileStream(req, file) {
      assertOwner(req, file);
      const copy = await getImageCopy(req, file, deps, 'read');
      if (copy) {
        return deps.adapters[copy.source].getDownloadStream(req, copy.storageKey ?? copy.filepath);
      }
      const client = deps.createClient(await getConnection(req, file, deps, false));
      const { body } = await client.files.content(file.file_id);
      return !body || body instanceof Readable ? body : Readable.fromWeb(body);
    },
  };
}

type DownloadFile = ArchivedFile & { filename: string };
type DownloadRequest = Request & { fileAccess: { file: DownloadFile } };

/** Archive files are only served through the authenticated streaming route. */
export function rejectArchiveDownloadUrl(
  req: DownloadRequest,
  res: Response,
  next: NextFunction,
): void {
  if (!checkOpenAIStorage(req.fileAccess.file.source ?? '')) {
    next();
    return;
  }
  res.status(501).send('Not Implemented');
}

/** Handles archive sources after file access has loaded and authorized the persisted record. */
export function createArchiveDownloadHandler(deps: {
  getStream: (req: Request, file: ArchivedFile) => Promise<Readable | null>;
  getMetadata: (file: DownloadFile) => Record<string, unknown>;
  getContentDisposition: (filename: string) => string;
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
}): (req: DownloadRequest, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    const { file } = req.fileAccess;
    if (!checkOpenAIStorage(file.source ?? '')) {
      next();
      return;
    }
    let stream: Readable | null = null;
    try {
      stream = await deps.getStream(req, file);
      if (res.destroyed || res.writableEnded) {
        disposeCodeApiUploadSource(stream);
        return;
      }
      if (!stream) {
        res.status(502).send('File storage returned no content');
        return;
      }
      res.set({
        'Content-Disposition': deps.getContentDisposition(file.filename),
        'Content-Type': 'application/octet-stream',
        'X-File-Metadata': encodeURIComponent(JSON.stringify(deps.getMetadata(file))),
      });
      pipeToResponse(stream, res, (error) =>
        deps.logger.error('[DOWNLOAD ROUTE] Archive stream failed:', getSafeErrorMetadata(error)),
      );
    } catch (error) {
      disposeCodeApiUploadSource(stream);
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof ArchivedFileUnavailableError) {
        res.status(503).send('Archived file storage is unavailable');
        return;
      }
      deps.logger.error('[DOWNLOAD ROUTE] Error downloading archive:', getSafeErrorMetadata(error));
      res.removeHeader('Content-Disposition');
      res.removeHeader('Content-Type');
      res.removeHeader('X-File-Metadata');
      res.status(500).send('Error downloading file');
    }
  };
}
