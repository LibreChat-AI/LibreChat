import axios from 'axios';
import { ref, getMetadata } from 'firebase/storage';
import { EModelEndpoint, FileSources } from 'librechat-data-provider';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type { AppConfig } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { CodeEnvironmentConfig } from '~/agents/execution';
import type { RagTokenSigner } from '~/crypto/jwt';
import type { TurnCaller } from '~/agents/scope';
import {
  codeExecutionHeaders,
  createCodeExecutionRouteKey,
  getCodeExecutionBaseUrl,
} from '~/agents/execution';
import { extractAzureBlobPath, extractFirebaseBlobPath } from './ownedBlobDelete';
import { getOutboundTimeoutMs, outboundRequestBudget } from '~/utils/timeouts';
import { codeServerHttpAgent, codeServerHttpsAgent } from '~/utils/code';
import { buildCodeEnvDownloadQuery } from '~/files/code/identity';
import { createConcurrencyLimiter } from '~/utils/promise';
import { getCodeApiAuthHeaders } from '~/auth/codeapi';
import { hasCloudFrontFile } from './cloudfront/crud';
import { getAzureContainerClient } from '~/cdn/azure';
import { createAxiosInstance } from '~/utils/axios';
import { getFirebaseStorage } from '~/cdn/firebase';
import { generateRagToken } from '~/crypto/jwt';
import { isRagEnabled } from '~/files/rag';
import { hasLocalFile } from './local';
import { hasS3File } from './s3/crud';

type Req = { user?: { id?: string; tenantId?: string }; config?: AppConfig };
type Target = {
  file_id: string;
  user?: string | { toString(): string };
  tenantId?: string;
  source?: string;
  filepath?: string;
  storageKey?: string;
  storageRegion?: string;
  metadata?: Record<string, unknown>;
};

export type StoredFileCheckerDeps = {
  hasLocalFile?: typeof hasLocalFile;
  hasS3File?: typeof hasS3File;
  hasCloudFrontFile?: typeof hasCloudFrontFile;
  getAzureContainerClient?: typeof getAzureContainerClient;
  getFirebaseStorage?: typeof getFirebaseStorage;
  getFirebaseRef?: typeof ref;
  getFirebaseMetadata?: typeof getMetadata;
  httpClient?: (config: AxiosRequestConfig) => Promise<AxiosResponse>;
  ragBaseUrl?: string;
  ragNamespaceConcurrency?: number;
  azureContainerName?: string;
  generateToken?: RagTokenSigner;
  getAuthHeaders?: typeof getCodeApiAuthHeaders;
  getBaseUrl?: typeof getCodeExecutionBaseUrl;
};

const CODE_PATH = /\/api\/files\/code\/download\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)(?:$|\?)/;
const STATEFUL_KEY = /^stateful:[a-f0-9]{32}$/;

function isOwnedBlob(ownerId: string, blobPath: string): boolean {
  const seg = blobPath.split('/');
  return seg.length >= 3 && seg[seg.length - 2] === ownerId && Boolean(seg[seg.length - 1]);
}

function httpStatus(error: unknown): number | undefined {
  if (error == null || typeof error !== 'object') return undefined;
  const response = 'response' in error ? error.response : undefined;
  if (response != null && typeof response === 'object' && 'status' in response) {
    return typeof response.status === 'number' ? response.status : undefined;
  }
  return undefined;
}

async function withTimeoutAndSignal<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    promise.catch(() => undefined);
    throw signal.reason ?? new Error('[hasStoredFile] Storage verification aborted');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const raced = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('[hasStoredFile] Storage verification timed out'));
    }, timeoutMs);
    timer.unref?.();
    if (signal) {
      onAbort = () =>
        reject(signal.reason ?? new Error('[hasStoredFile] Storage verification aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, raced]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function withAbortSignal<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  work: (combined: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('[hasStoredFile] Storage verification timed out')),
    timeoutMs,
  );
  timer.unref?.();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Verifies backing storage bytes exist. Returns `false` only for confirmed absence or ineligible
 * records, and propagates operational storage or network failures to the caller's boundary.
 */
export function createStoredFileChecker(
  deps: StoredFileCheckerDeps = {},
): (req: Req, file: Target, options?: { signal?: AbortSignal }) => Promise<boolean> {
  const checkLocal = deps.hasLocalFile ?? hasLocalFile;
  const checkS3 = deps.hasS3File ?? hasS3File;
  const checkCloudFront = deps.hasCloudFrontFile ?? hasCloudFrontFile;
  const getAzure = deps.getAzureContainerClient ?? getAzureContainerClient;
  const getFirebase = deps.getFirebaseStorage ?? getFirebaseStorage;
  const createFirebaseRef = deps.getFirebaseRef ?? ref;
  const readFirebaseMeta = deps.getFirebaseMetadata ?? getMetadata;
  let codeClient: ReturnType<typeof createAxiosInstance> | undefined;
  const codeHttp =
    deps.httpClient ??
    ((config: AxiosRequestConfig) => {
      codeClient ??= createAxiosInstance();
      return codeClient(config);
    });
  const ragHttp = deps.httpClient ?? ((config: AxiosRequestConfig) => axios(config));
  const signRag = deps.generateToken ?? generateRagToken;
  const codeAuth = deps.getAuthHeaders ?? getCodeApiAuthHeaders;
  const codeBase = deps.getBaseUrl ?? getCodeExecutionBaseUrl;

  return async (req, file, options) => {
    const ownerId =
      req.user?.id ?? (typeof file.user === 'string' ? file.user : file.user?.toString?.());
    if (!ownerId) return false;
    const signal = options?.signal;
    const fileFetchMs = getOutboundTimeoutMs(req.config, 'fileFetchMs');
    switch (file.source ?? FileSources.local) {
      case FileSources.local:
        return await withTimeoutAndSignal(
          checkLocal({ ...req, user: { id: ownerId } }, file),
          fileFetchMs,
          signal,
        );
      case FileSources.s3:
        return await checkS3(req as TurnCaller, file as TFile, signal ? { signal } : undefined);
      case FileSources.cloudfront:
        return await checkCloudFront(
          req as TurnCaller,
          file as TFile,
          signal ? { signal } : undefined,
        );
      case FileSources.azure_blob: {
        if (!file.filepath) return false;
        const container = await getAzure(deps.azureContainerName);
        if (!container) {
          throw new Error('[hasStoredFile] Azure Blob Storage is not initialized');
        }
        let blob: string;
        try {
          blob = extractAzureBlobPath(file.filepath, container.containerName);
        } catch {
          return false;
        }
        if (!isOwnedBlob(ownerId, blob)) return false;
        return await withAbortSignal(fileFetchMs, signal, (abortSignal) =>
          container.getBlockBlobClient(blob).exists({ abortSignal }),
        );
      }
      case FileSources.firebase: {
        if (!file.filepath) return false;
        let blob: string;
        try {
          blob = extractFirebaseBlobPath(file.filepath);
        } catch {
          return false;
        }
        if (!isOwnedBlob(ownerId, blob)) return false;
        const storage = getFirebase();
        if (!storage) {
          throw new Error('[hasStoredFile] Firebase Storage is not initialized');
        }
        try {
          await withTimeoutAndSignal(
            readFirebaseMeta(createFirebaseRef(storage, blob)),
            fileFetchMs,
            signal,
          );
          return true;
        } catch (error) {
          if ((error as { code?: string })?.code === 'storage/object-not-found') return false;
          throw error;
        }
      }
      case FileSources.execute_code: {
        const match = file.filepath ? CODE_PATH.exec(file.filepath) : null;
        if (!match) return false;
        const params = new URL(file.filepath!, 'http://local').searchParams;
        const profile = params.get('execution_profile') ?? 'default';
        const routeKey = params.get('execution_route_key');
        if (
          (profile !== 'default' && profile !== 'stateful') ||
          (routeKey != null && (profile !== 'stateful' || !STATEFUL_KEY.test(routeKey)))
        ) {
          return false;
        }
        const envs =
          req.config?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments;
        const env: CodeEnvironmentConfig | undefined = routeKey
          ? envs?.find((c) => createCodeExecutionRouteKey('stateful', c) === routeKey)
          : undefined;
        if ((routeKey && !env) || env?.refused) {
          throw new Error('[hasStoredFile] Code environment is unavailable');
        }
        const bridgeWorkerId = env?.workerId ?? env?.pairing?.workerId;
        try {
          const res = await codeHttp({
            method: 'get',
            url: `${codeBase(profile, env)}/download/${match[1]}/${match[2]}${buildCodeEnvDownloadQuery({ kind: 'user', id: ownerId })}`,
            responseType: 'stream',
            headers: {
              'User-Agent': 'LibreChat/1.0',
              ...(await codeAuth(req as TurnCaller, bridgeWorkerId)),
              ...(profile === 'stateful'
                ? codeExecutionHeaders({ executionProfile: profile, bridgeWorkerId })
                : {}),
            },
            httpAgent: codeServerHttpAgent,
            httpsAgent: codeServerHttpsAgent,
            ...outboundRequestBudget(fileFetchMs, 'fileFetchMs', signal),
          });
          (res?.data as { destroy?: () => void } | undefined)?.destroy?.();
          return res.status >= 200 && res.status < 300;
        } catch (error) {
          (
            error as { response?: { data?: { destroy?: () => void } } } | null
          )?.response?.data?.destroy?.();
          if (httpStatus(error) === 404) return false;
          throw error;
        }
      }
      case FileSources.vectordb: {
        if (!isRagEnabled(deps.ragBaseUrl)) {
          throw new Error('[hasStoredFile] RAG API is not configured');
        }
        const raw = (file.metadata as { embeddedEntities?: unknown } | undefined)?.embeddedEntities;
        const entities = Array.isArray(raw)
          ? raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        // Every recorded entity namespace holds an independent embedding; unscoped uploads live
        // in RAG's public scope (`undefined`). Every required scope must still hold `file_id`.
        const required = entities.length > 0 ? [...new Set(entities)] : [undefined];
        const configuredConcurrency = req.config?.fileConfig?.vectorDeletionConcurrency;
        const ragConcurrency =
          typeof configuredConcurrency === 'number' &&
          Number.isInteger(configuredConcurrency) &&
          configuredConcurrency >= 1
            ? configuredConcurrency
            : (deps.ragNamespaceConcurrency ?? 4);
        const limit = createConcurrencyLimiter(ragConcurrency);
        const probe = new AbortController();
        const onAbort = () => probe.abort(signal?.reason);
        if (signal?.aborted) {
          probe.abort(signal.reason);
        } else {
          signal?.addEventListener('abort', onAbort, { once: true });
        }
        let missing = false;
        let operational: unknown;
        try {
          await Promise.all(
            required.map((entityId) =>
              limit(async () => {
                if (missing || operational !== undefined || probe.signal.aborted) return;
                try {
                  const { data } = await ragHttp({
                    method: 'get',
                    url: `${deps.ragBaseUrl}/ids`,
                    ...(entityId && { params: { entity_id: entityId } }),
                    headers: {
                      Authorization: `Bearer ${await signRag(ownerId, entityId)}`,
                      accept: 'application/json',
                    },
                    ...outboundRequestBudget(
                      getOutboundTimeoutMs(req.config, 'ragMs'),
                      'ragMs',
                      probe.signal,
                    ),
                  });
                  if (!Array.isArray(data) || data.some((id) => typeof id !== 'string')) {
                    operational ??= new Error('[hasStoredFile] Unexpected RAG /ids response');
                    probe.abort();
                    return;
                  }
                  if (!data.includes(file.file_id)) {
                    missing = true;
                    probe.abort();
                  }
                } catch (error) {
                  if (!missing) {
                    operational ??= error;
                    probe.abort();
                  }
                }
              }),
            ),
          );
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (missing) return false;
        if (signal?.aborted) {
          throw signal.reason ?? new Error('[hasStoredFile] Storage verification aborted');
        }
        if (operational !== undefined) throw operational;
        return true;
      }
      default:
        return false;
    }
  };
}
