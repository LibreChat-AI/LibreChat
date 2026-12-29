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
import { getCodeApiAuthHeaders } from '~/auth/codeapi';
import { hasCloudFrontFile } from './cloudfront/crud';
import { getAzureContainerClient } from '~/cdn/azure';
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
  getFirebaseMetadata?: typeof getMetadata;
  httpClient?: (config: AxiosRequestConfig) => Promise<AxiosResponse>;
  ragBaseUrl?: string;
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

/**
 * Verifies backing storage bytes exist. Returns `false` only for confirmed absence or ineligible
 * records, and propagates operational storage or network failures to the caller's boundary.
 */
export function createStoredFileChecker(
  deps: StoredFileCheckerDeps = {},
): (req: Req, file: Target) => Promise<boolean> {
  const checkLocal = deps.hasLocalFile ?? hasLocalFile;
  const checkS3 = deps.hasS3File ?? hasS3File;
  const checkCloudFront = deps.hasCloudFrontFile ?? hasCloudFrontFile;
  const getAzure = deps.getAzureContainerClient ?? getAzureContainerClient;
  const getFirebase = deps.getFirebaseStorage ?? getFirebaseStorage;
  const readFirebaseMeta = deps.getFirebaseMetadata ?? getMetadata;
  const http = deps.httpClient ?? ((config) => axios(config));
  const signRag = deps.generateToken ?? generateRagToken;
  const codeAuth = deps.getAuthHeaders ?? getCodeApiAuthHeaders;
  const codeBase = deps.getBaseUrl ?? getCodeExecutionBaseUrl;

  return async (req, file) => {
    const ownerId =
      req.user?.id ?? (typeof file.user === 'string' ? file.user : file.user?.toString?.());
    if (!ownerId) return false;
    switch (file.source ?? FileSources.local) {
      case FileSources.local:
        return await checkLocal({ ...req, user: { id: ownerId } }, file);
      case FileSources.s3:
        return await checkS3(req as TurnCaller, file as TFile);
      case FileSources.cloudfront:
        return await checkCloudFront(req as TurnCaller, file as TFile);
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
        return await container.getBlockBlobClient(blob).exists({
          abortSignal: AbortSignal.timeout(getOutboundTimeoutMs(req.config, 'fileFetchMs')),
        });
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
          await readFirebaseMeta(ref(storage, blob));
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
        if ((routeKey && !env) || env?.refused) return false;
        const bridgeWorkerId = env?.workerId ?? env?.pairing?.workerId;
        try {
          const res = await http({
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
            ...outboundRequestBudget(
              getOutboundTimeoutMs(req.config, 'fileFetchMs'),
              'fileFetchMs',
            ),
          });
          (res?.data as { destroy?: () => void } | undefined)?.destroy?.();
          return res.status >= 200 && res.status < 300;
        } catch (error) {
          const status = httpStatus(error);
          if (status === 404 || status === 403) return false;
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
        // Match createVectorFileDeleter: unscoped embeds can live in RAG's public scope too.
        const results = await Promise.all(
          [...new Set(entities), undefined].map(async (entityId) => {
            try {
              const { data } = await http({
                method: 'get',
                url: `${deps.ragBaseUrl}/ids`,
                ...(entityId && { params: { entity_id: entityId } }),
                headers: {
                  Authorization: `Bearer ${await signRag(ownerId, entityId)}`,
                  accept: 'application/json',
                },
                ...outboundRequestBudget(getOutboundTimeoutMs(req.config, 'ragMs'), 'ragMs'),
              });
              return { present: Array.isArray(data) && data.includes(file.file_id) };
            } catch (error) {
              if (httpStatus(error) === 404) return { present: false };
              return { present: false, error };
            }
          }),
        );
        if (results.some((r) => r.present)) return true;
        const operational = results.find((r) => r.error !== undefined)?.error;
        if (operational !== undefined) throw operational;
        return false;
      }
      default:
        return false;
    }
  };
}
