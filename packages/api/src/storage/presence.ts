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

/** Verifies backing storage bytes exist; fails closed (`false`) on missing objects or errors. */
export function createStoredFileChecker(
  deps: StoredFileCheckerDeps = {},
): (req: Req, file: Target) => Promise<boolean> {
  const http = deps.httpClient ?? ((config) => axios(config));
  const signRag = deps.generateToken ?? generateRagToken;
  const codeAuth = deps.getAuthHeaders ?? getCodeApiAuthHeaders;
  const codeBase = deps.getBaseUrl ?? getCodeExecutionBaseUrl;

  return async (req, file) => {
    const ownerId =
      req.user?.id ?? (typeof file.user === 'string' ? file.user : file.user?.toString?.());
    if (!ownerId) return false;
    try {
      switch (file.source ?? FileSources.local) {
        case FileSources.local:
          return await hasLocalFile({ ...req, user: { id: ownerId } }, file);
        case FileSources.s3:
          return await hasS3File(req as TurnCaller, file as TFile);
        case FileSources.cloudfront:
          return await hasCloudFrontFile(req as TurnCaller, file as TFile);
        case FileSources.azure_blob: {
          const container = file.filepath
            ? await getAzureContainerClient(deps.azureContainerName)
            : null;
          if (!container || !file.filepath) return false;
          const blob = extractAzureBlobPath(file.filepath, container.containerName);
          if (!isOwnedBlob(ownerId, blob)) return false;
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 15_000);
          try {
            return await container
              .getBlockBlobClient(blob)
              .exists({ abortSignal: controller.signal });
          } finally {
            clearTimeout(timeout);
          }
        }
        case FileSources.firebase: {
          const storage = file.filepath ? getFirebaseStorage() : null;
          if (!storage || !file.filepath) return false;
          const blob = extractFirebaseBlobPath(file.filepath);
          if (!isOwnedBlob(ownerId, blob)) return false;
          await getMetadata(ref(storage, blob));
          return true;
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
            timeout: 15000,
          });
          (res?.data as { destroy?: () => void } | undefined)?.destroy?.();
          return res.status >= 200 && res.status < 300;
        }
        case FileSources.vectordb: {
          if (!isRagEnabled(deps.ragBaseUrl)) return false;
          const raw = (file.metadata as { embeddedEntities?: unknown } | undefined)
            ?.embeddedEntities;
          const entities = Array.isArray(raw)
            ? raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
          // Match createVectorFileDeleter: unscoped embeds can live in RAG's public scope too.
          const checks = await Promise.all(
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
                return Array.isArray(data) && data.includes(file.file_id);
              } catch {
                return false;
              }
            }),
          );
          return checks.some(Boolean);
        }
        default:
          return false;
      }
    } catch {
      return false;
    }
  };
}
