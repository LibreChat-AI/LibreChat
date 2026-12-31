import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { logger } from '@librechat/data-schemas';
import { getCodeBaseURL } from '@librechat/agents';
import { createHash, randomUUID } from 'node:crypto';
import {
  FileContext,
  FileSources,
  getCodeEnvRefs,
  mergeCodeEnvRef,
  resolveSandboxFilename,
} from 'librechat-data-provider';
import type { CodeEnvRef, CodeEnvRefContent, CodeEnvRefMap, TFile } from 'librechat-data-provider';
import type { Readable } from 'node:stream';
import type { CodeApiRateLimitBudget, CodeApiUploadRegistry } from '~/utils';
import type { FileStorageUploadObserver } from '../operations';
import type { CodeExecutionContext } from '~/agents/execution';
import type { CodeEnvIdentity } from '~/files/code/identity';
import type { TurnCaller } from '~/agents/scope';
import type { ServerRequest } from '~/types';
import {
  logAxiosError,
  createAxiosInstance,
  createCodeApiRateLimitBudget,
  codeServerHttpAgent,
  codeServerHttpsAgent,
  getCodeApiUploadOptions,
  disposeCodeApiUploadSource,
  isCodeApiPayloadTooLargeError,
  withCodeApiUploadRecovery,
  capFileName,
} from '~/utils';
import {
  digestCodeUpload,
  getSnapshotReceipt,
  provesStoredContent,
  checkCodeFileActive,
} from '~/files/code/receipt';
import { buildCodeEnvIdentityParams, getCodeEnvSessionObjects } from '~/files/code/identity';
import { CODE_UPLOAD_BATCH_MAX_BYTES, uploadCodeEnvBatch } from '~/files/code/batch';
import { getCodeEnvUploadFilename, getUploadedCodeEnvFilename } from '../code/form';
import { codeExecutionHeaders } from '~/agents/execution';
import { getCodeApiAuthHeaders } from '~/auth/codeapi';
import { getCodeUploadBaseUrl } from '../code/upload';
import { resolveDownloadPath } from '~/storage/path';
import { dispatchCodeApiUpload } from '../dispatch';

/** Storage strategy lookup, injected so this module stays free of the api workspace. */
export interface ProvisionDeps {
  env?: NodeJS.ProcessEnv;
  /** Limits concurrent uploads. Every uploader of the process has to share one. */
  uploadRegistry: CodeApiUploadRegistry;
  getStrategyFunctions: (source: string) => {
    getDownloadStream?: (
      req: ServerRequest,
      filepath: string,
      options?: { signal?: AbortSignal },
    ) => Promise<Readable>;
    handleFileUpload?: (params: Record<string, unknown>) => Promise<{
      storage_session_id: string;
      file_id: string;
      filename?: string;
    }>;
  };
  uploadVectors: (params: {
    req: ServerRequest;
    file: { path: string; originalname: string; mimetype?: string; size?: number };
    file_id: string;
    entity_id?: string;
    signal?: AbortSignal;
    onUploadStart?: FileStorageUploadObserver;
  }) => Promise<{ embedded?: boolean } | undefined>;
  loadAuthValues: (params: {
    userId: string;
    authFields: string[];
    throwError?: boolean;
  }) => Promise<Record<string, string | undefined>>;
}

/** The Code API deployment an agent resolved for this turn. */
export interface CodeExecutionRoute {
  baseUrl?: string;
  executionProfile?: 'default' | 'stateful';
  executionRouteKey?: string;
}

/** Deferred database write produced by a successful provisioning call. */
export interface ProvisionFileUpdate {
  file_id: string;
  metadata?: Record<string, unknown>;
  embedded?: boolean;
}

/** One route pointer, written on its own so concurrent routes do not overwrite each other. */
export interface CodeEnvRefUpdate {
  file_id: string;
  routeKey: string;
  ref: CodeEnvRef;
  legacyRef?: CodeEnvRef;
}

/** Merged code-environment pointers written after a successful sandbox upload. */
export interface CodeEnvReferenceSetResult {
  codeEnvRef?: CodeEnvRef;
  codeEnvRefs?: CodeEnvRefMap;
}

export interface StoredFileDigest {
  sha256: string;
  bytes: number;
}

/** A code-environment upload's pointers, ready to persist for its file. */
export interface ProvisionedCodeFile {
  referenceSet: CodeEnvReferenceSetResult;
  refUpdate: CodeEnvRefUpdate;
  /** The name the sandbox stored it under, which a converted image renames. */
  sandboxFilename: string;
}

/** One file of a batched code-environment upload. */
export interface CodeBatchProvisionFile {
  file: TFile;
  sandboxFilename?: string;
  onUploadStart?: FileStorageUploadObserver;
}

/** A batched file whose stored bytes would take its batch past what it may hold in memory. */
class CodeBatchOverflowError extends Error {
  constructor() {
    super('Stored file exceeds the batched upload size');
    this.name = 'CodeBatchOverflowError';
  }
}

/** Storage reads a batch may have open at once. */
const CODE_BATCH_READ_CONCURRENCY = 4;

interface PreparedCodeUpload {
  /** Position in the caller's batch. */
  index: number;
  filename: string;
  buffer: Buffer;
  content: CodeEnvRefContent;
}

export interface ProvisionService {
  loadCodeApiKey: (userId: string) => Promise<string | undefined>;
  provisionToCodeEnv: (params: {
    req: ServerRequest;
    file: TFile;
    entity_id?: string;
    route?: CodeExecutionRoute;
    sandboxFilename?: string;
    signal?: AbortSignal;
    rateLimitBudget?: CodeApiRateLimitBudget;
    onUploadStart?: FileStorageUploadObserver;
  }) => Promise<ProvisionedCodeFile>;
  /**
   * Provisions several files of one scope with a single Code API request, which its upload
   * limiter counts once, and records what each stored so a later turn can prove it unchanged.
   * Settles per file, in the order given.
   */
  provisionBatchToCodeEnv: (params: {
    req: ServerRequest;
    files: readonly CodeBatchProvisionFile[];
    entity_id?: string;
    route?: CodeExecutionRoute;
    signal?: AbortSignal;
    rateLimitBudget?: CodeApiRateLimitBudget;
  }) => Promise<Array<PromiseSettledResult<ProvisionedCodeFile>>>;
  provisionToVectorDB: (params: {
    req: ServerRequest;
    file: TFile;
    entity_id?: string;
    existingStream?: Readable;
    signal?: AbortSignal;
    onUploadStart?: FileStorageUploadObserver;
  }) => Promise<{ embedded: boolean; fileUpdate: ProvisionFileUpdate | null }>;
  /** SHA-256 and length of the stored bytes, the same bytes a code-environment upload sends;
   *  null when the file's storage cannot be streamed. */
  digestFile: (params: {
    req: ServerRequest;
    file: TFile;
    signal?: AbortSignal;
  }) => Promise<StoredFileDigest | null>;
  checkSessionsAlive: (params: {
    files: TFile[];
    apiKey?: string;
    req?: TurnCaller;
    staleSafeWindowMs?: number;
    /** Deployment this turn runs on. Refs are deployment-local, so a ref is probed
     *  against the Code API that issued it, not against the default one. */
    baseURL?: string;
    routeKey?: string;
    /** Wire profile and worker of that deployment. A worker-bound route authorizes
     *  only a bearer minted for its worker, exactly as its uploads and reads do. */
    executionProfile?: CodeExecutionContext['executionProfile'];
    bridgeWorkerId?: string;
  }) => Promise<Set<string>>;
}

/**
 * Provisioning service for the code environment and vector store.
 *
 * Storage strategies, vector upload, and credential lookup live in the api workspace,
 * so they are injected rather than imported: that keeps the logic here, where it is
 * type checked, and leaves only wiring on the other side.
 */
/** The reference a given deployment issued, across both the per-route map and the
 *  legacy single pointer. A ref from another deployment answers for another Code API. */
const codeEnvRefForRoute = (file: TFile, routeKey: string): CodeEnvRef | undefined =>
  getCodeEnvRefs(file.metadata).find(([key]) => key === routeKey)?.[1];

export function createProvisionService({
  env = {},
  uploadRegistry,
  getStrategyFunctions,
  uploadVectors,
  loadAuthValues,
}: ProvisionDeps): ProvisionService {
  /* Created on first use rather than at module load: this module is pulled into the
   * OpenAI-compatible controllers, whose tests partially mock @librechat/api, and a
   * load-time call would throw before any provisioning is even requested. */
  let axiosInstance;
  const getAxios = () => (axiosInstance ??= createAxiosInstance());

  /* Sources whose `getDownloadStream` takes `(req, filepath)` and returns a readable.
   * Others diverge: `openai` takes `(file_id, client)` and `execute_code` takes
   * `(fileIdentifier, identity, req)` returning an Axios response, so calling them
   * through this contract fails. An allowlist keeps an unfamiliar source skipped
   * rather than mis-invoked. */
  const STORAGE_STREAM_SOURCES = new Set([
    FileSources.local,
    FileSources.s3,
    FileSources.cloudfront,
    FileSources.azure_blob,
    FileSources.firebase,
  ]);

  /** Resolves a storage download stream, or null when the source uses a different contract. */
  async function getStorageStream(
    file: TFile,
    req: ServerRequest,
    signal?: AbortSignal,
  ): Promise<Readable | null> {
    if (file.source == null || !STORAGE_STREAM_SOURCES.has(file.source)) {
      logger.warn(
        `[provision] Cannot stream "${file.filename}" (${file.file_id}) from source "${file.source}": unsupported download contract`,
      );
      return null;
    }
    const { getDownloadStream } = getStrategyFunctions(file.source as string);
    if (!getDownloadStream) {
      return null;
    }
    signal?.throwIfAborted();
    const stream = await getDownloadStream(req, resolveDownloadPath(file), { signal });
    if (signal?.aborted) {
      disposeCodeApiUploadSource(stream);
      signal.throwIfAborted();
    }
    return stream;
  }

  /**
   * Auth for a liveness probe against the route that issued the refs, matching what that
   * route's uploads, reads and executions send. The legacy key belongs to the default
   * Code API alone: an attached or stateful route never receives it, and a worker-bound
   * route gets a bearer minted for its worker plus the route headers. Returns null when
   * there is nothing to authenticate with, neither a request to mint from nor a key this
   * route accepts, since the probe could only be rejected.
   */
  async function buildSessionProbeHeaders({
    apiKey,
    req,
    routeKey,
    executionProfile,
    bridgeWorkerId,
  }: {
    apiKey?: string;
    req?: TurnCaller;
    routeKey?: string;
    executionProfile?: CodeExecutionContext['executionProfile'];
    bridgeWorkerId?: string;
  }): Promise<Record<string, string> | null> {
    const isDefaultRoute = (routeKey ?? 'default') === 'default';
    const authHeaders = await getCodeApiAuthHeaders(req, bridgeWorkerId);
    const legacyKey = isDefaultRoute && authHeaders.Authorization == null ? apiKey : undefined;
    if (req == null && authHeaders.Authorization == null && !legacyKey) {
      return null;
    }
    return {
      'User-Agent': 'LibreChat/1.0',
      ...(legacyKey ? { 'X-API-Key': legacyKey } : {}),
      ...authHeaders,
      ...(executionProfile ? codeExecutionHeaders({ executionProfile, bridgeWorkerId }) : {}),
    };
  }

  /** Env var holding the code-execution API key (symmetric with LIBRECHAT_CODE_BASEURL). */
  const CODE_API_KEY_FIELD = 'LIBRECHAT_CODE_API_KEY';

  /**
   * Loads the code-execution API key for a user. Call once per request and pass the
   * result to checkSessionsAlive to avoid redundant lookups. Returns undefined when
   * no key is configured; JWT-mode code auth can still authorize provisioning.
   *
   * @param {string} userId
   * @returns {Promise<string | undefined>} The code-execution API key, if configured
   */
  async function loadCodeApiKey(userId: string): Promise<string | undefined> {
    const result = await loadAuthValues({
      userId,
      authFields: [CODE_API_KEY_FIELD],
      throwError: false,
    });
    return result[CODE_API_KEY_FIELD];
  }

  /**
   * Provisions a file to the code execution environment.
   * Gets a read stream from our storage and uploads to the code env, persisting
   * the resulting `codeEnvRef` so downstream readers (primeFiles, code env
   * categorization) can locate the sandbox copy on subsequent turns.
   *
   * @param {object} params
   * @param {object} params.req - Express request object (needs req.user.id)
   * @param {import('librechat-data-provider').TFile} params.file - The file record from DB
   * @param {string} [params.entity_id] - Optional entity ID (agent_id); when present the ref
   *   is scoped to `kind: 'agent'`, otherwise it falls back to `kind: 'user'`.
   * @returns {Promise<{ referenceSet: { codeEnvRef: object, codeEnvRefs: object }, fileUpdate: object }>}
   *   Merged pointers plus the deferred DB update
   */
  async function provisionToCodeEnv({
    req,
    file,
    entity_id,
    route,
    sandboxFilename: requestedSandboxFilename,
    signal,
    rateLimitBudget,
    onUploadStart,
  }: {
    req: ServerRequest;
    file: TFile;
    entity_id?: string;
    route?: CodeExecutionRoute;
    sandboxFilename?: string;
    signal?: AbortSignal;
    rateLimitBudget?: CodeApiRateLimitBudget;
    onUploadStart?: FileStorageUploadObserver;
  }) {
    signal?.throwIfAborted();
    const { handleFileUpload: uploadCodeEnvFile } = getStrategyFunctions(FileSources.execute_code);
    if (!uploadCodeEnvFile) {
      throw new Error('Code environment upload strategy is unavailable');
    }
    const kind: 'agent' | 'user' = entity_id ? 'agent' : 'user';
    const id = entity_id ?? (req.user?.id as string);

    /* Upload to the deployment this agent actually resolved. Hard-coding the default
     * meant a stateful agent's file was uploaded to the wrong Code API and then had to
     * be re-uploaded by priming, and a deployment whose only healthy Code API is the
     * configured stateful one could not provision at all. */
    const executionProfile = route?.executionProfile ?? 'default';
    const sandboxFilename = getCodeEnvUploadFilename(
      resolveSandboxFilename(requestedSandboxFilename ?? file.filename, file.type),
    );
    const uploadOptions = getCodeApiUploadOptions(
      req,
      route?.executionRouteKey ?? route?.baseUrl ?? executionProfile,
    );
    const uploaded = await withCodeApiUploadRecovery({
      registry: uploadRegistry,
      scope: uploadOptions.scope,
      concurrency: uploadOptions.concurrency,
      label: `uploading "${file.filename}" to the code environment`,
      budget: rateLimitBudget ?? createCodeApiRateLimitBudget(uploadOptions.retryWaitMs),
      signal,
      onWait: (waitMs) =>
        logger.warn(
          `[provisionToCodeEnv] Rate-limited uploading file ${file.file_id}; retrying in ${waitMs}ms`,
        ),
      openSource: async () => {
        const stream = await getStorageStream(file, req, signal);
        signal?.throwIfAborted();
        if (!stream) {
          throw new Error(
            `Cannot provision file "${file.filename}" to code env: storage source "${file.source}" does not support download streams`,
          );
        }
        return stream;
      },
      upload: (stream) =>
        uploadCodeEnvFile({
          req,
          stream,
          filename: sandboxFilename,
          kind,
          id,
          ...(route?.baseUrl ? { codeApiBaseUrl: route.baseUrl } : {}),
          executionProfile,
          signal,
          onUploadStart,
        }),
    });

    /* A successful upload must reach pointer persistence even if cancellation just arrived. */
    /* Merge rather than overwrite: the eager upload path persists the same shape via
     * mergeCodeEnvRef, so both the legacy pointer and the route-keyed map stay in sync
     * and pointers for other Code API routes survive re-provisioning. */
    const storedSandboxFilename = getUploadedCodeEnvFilename(uploaded, sandboxFilename);
    const ref: CodeEnvRef = {
      kind,
      id,
      storage_session_id: uploaded.storage_session_id,
      file_id: uploaded.file_id,
      executionProfile,
      ...(route?.executionRouteKey ? { executionRouteKey: route.executionRouteKey } : {}),
      provisionedAt: Date.now(),
      sandboxFilename: storedSandboxFilename,
    };
    const referenceSet = mergeCodeEnvRef(file.metadata, ref);
    const routeKey = route?.executionRouteKey ?? executionProfile;

    logger.debug(
      `[provisionToCodeEnv] Provisioned file "${file.filename}" (${file.file_id}) to code env`,
    );

    return {
      referenceSet,
      sandboxFilename: storedSandboxFilename,
      refUpdate: {
        file_id: file.file_id,
        routeKey,
        ref,
        ...(referenceSet.codeEnvRef ? { legacyRef: referenceSet.codeEnvRef } : {}),
      },
    };
  }

  /**
   * Reads a stored file into memory against the allowance its batch shares. Sizes come from
   * the bytes actually read, not the record, so however many files understate theirs the
   * batch never holds more than one request may carry.
   */
  async function readStoredFile(
    file: TFile,
    req: ServerRequest,
    held: { bytes: number },
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const stream = await getStorageStream(file, req, signal);
    if (!stream) {
      throw new Error(
        `Cannot provision file "${file.filename}" to code env: storage source "${file.source}" does not support download streams`,
      );
    }
    const abort = () => stream.destroy(signal?.reason instanceof Error ? signal.reason : undefined);
    signal?.addEventListener('abort', abort, { once: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of stream) {
        const buffer: Buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        bytes += buffer.byteLength;
        held.bytes += buffer.byteLength;
        if (held.bytes > CODE_UPLOAD_BATCH_MAX_BYTES) {
          stream.destroy();
          throw new CodeBatchOverflowError();
        }
        chunks.push(buffer);
      }
      signal?.throwIfAborted();
    } catch (error) {
      held.bytes -= bytes;
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    return Buffer.concat(chunks, bytes);
  }

  async function provisionBatchToCodeEnv({
    req,
    files,
    entity_id,
    route,
    signal,
    rateLimitBudget,
  }: {
    req: ServerRequest;
    files: readonly CodeBatchProvisionFile[];
    entity_id?: string;
    route?: CodeExecutionRoute;
    signal?: AbortSignal;
    rateLimitBudget?: CodeApiRateLimitBudget;
  }): Promise<Array<PromiseSettledResult<ProvisionedCodeFile>>> {
    signal?.throwIfAborted();
    const kind: 'agent' | 'user' = entity_id ? 'agent' : 'user';
    const id = entity_id ?? (req.user?.id as string);
    const executionProfile = route?.executionProfile ?? 'default';
    const routeKey = route?.executionRouteKey ?? executionProfile;
    const settled = new Array<PromiseSettledResult<ProvisionedCodeFile> | undefined>(files.length);
    /** Files whose record understated their size; a stream keeps their bytes out of memory. */
    const overflowed: number[] = [];
    const held = { bytes: 0 };
    let prepared: PreparedCodeUpload[] | undefined;

    /* Runs inside the upload slot, so only as many batches as may upload at once are ever
     * held in memory, and is kept across rate-limit retries of the same request. */
    const prepare = async (): Promise<PreparedCodeUpload[]> => {
      if (prepared) {
        return prepared;
      }
      const read: PreparedCodeUpload[] = [];
      let next = 0;
      const readNext = async (): Promise<void> => {
        while (next < files.length) {
          const index = next++;
          const { file, sandboxFilename } = files[index];
          try {
            const buffer = await readStoredFile(file, req, held, signal);
            read.push({
              index,
              buffer,
              content: digestCodeUpload(buffer),
              filename: getCodeEnvUploadFilename(
                resolveSandboxFilename(sandboxFilename ?? file.filename, file.type),
              ),
            });
          } catch (error) {
            if (error instanceof CodeBatchOverflowError) {
              overflowed.push(index);
            } else {
              settled[index] = { status: 'rejected', reason: error };
            }
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CODE_BATCH_READ_CONCURRENCY, files.length) }, readNext),
      );
      signal?.throwIfAborted();
      prepared = read.sort((a, b) => a.index - b.index);
      return prepared;
    };

    const uploadOptions = getCodeApiUploadOptions(
      req,
      route?.executionRouteKey ?? route?.baseUrl ?? executionProfile,
    );
    try {
      const uploaded = await withCodeApiUploadRecovery({
        registry: uploadRegistry,
        scope: uploadOptions.scope,
        concurrency: uploadOptions.concurrency,
        label: `uploading ${files.length} file(s) to the code environment`,
        budget: rateLimitBudget ?? createCodeApiRateLimitBudget(uploadOptions.retryWaitMs),
        signal,
        onWait: (waitMs) =>
          logger.warn(
            `[provisionBatchToCodeEnv] Rate-limited uploading ${files.length} file(s); retrying in ${waitMs}ms`,
          ),
        openSource: prepare,
        upload: async (batch) => {
          if (batch.length === 0) {
            return null;
          }
          const baseUrl = getCodeUploadBaseUrl(route?.baseUrl ?? getCodeBaseURL(), env);
          const authHeaders = await getCodeApiAuthHeaders(req);
          signal?.throwIfAborted();
          const response = await dispatchCodeApiUpload(
            batch.map(({ index }) => files[index].onUploadStart),
            () =>
              uploadCodeEnvBatch({
                request: getAxios(),
                baseUrl,
                headers: {
                  'User-Agent': 'LibreChat/1.0',
                  'User-Id': req.user?.id as string,
                  ...authHeaders,
                  ...codeExecutionHeaders({ executionProfile }),
                },
                identity: { kind, id },
                files: batch,
                signal,
              }),
          );
          return { batch, response };
        },
      });
      const provisionedAt = Date.now();
      const batch = uploaded?.batch ?? [];
      const outcomes = uploaded?.response.files ?? [];
      const storage_session_id = uploaded?.response.storage_session_id ?? '';
      for (let i = 0; i < batch.length; i++) {
        const { index, filename, content } = batch[i];
        const { file, onUploadStart } = files[index];
        const outcome = outcomes[i];
        if (outcome.status !== 'success') {
          /* Only the service's own refusal of this file establishes that nothing was stored.
           * A file it did not answer for keeps its claim, like any upload with a lost reply. */
          if (outcome.status === 'error') {
            onUploadStart?.('rejected');
          }
          settled[index] = {
            status: 'rejected',
            reason: new Error(
              `Code API did not confirm "${file.filename}" (${file.file_id}): ${outcome.error}`,
            ),
          };
          continue;
        }
        const storedSandboxFilename = getUploadedCodeEnvFilename(outcome, filename);
        const ref: CodeEnvRef = {
          kind,
          id,
          storage_session_id,
          file_id: outcome.fileId,
          executionProfile,
          ...(route?.executionRouteKey ? { executionRouteKey: route.executionRouteKey } : {}),
          provisionedAt,
          sandboxFilename: storedSandboxFilename,
          content,
        };
        const referenceSet = mergeCodeEnvRef(file.metadata, ref);
        settled[index] = {
          status: 'fulfilled',
          value: {
            referenceSet,
            sandboxFilename: storedSandboxFilename,
            refUpdate: {
              file_id: file.file_id,
              routeKey,
              ref,
              ...(referenceSet.codeEnvRef ? { legacyRef: referenceSet.codeEnvRef } : {}),
            },
          },
        };
      }
      if (batch.length > 0) {
        logger.debug(
          `[provisionBatchToCodeEnv] Provisioned ${batch.length} file(s) to code env in one request`,
        );
      }
    } catch (error) {
      /* A multi-file batch can exceed the Code API or proxy body limit even when smaller
       * files in it fit on their own. Fall back to single-file streaming uploads so each
       * file is judged individually instead of rejecting the entire batch with 413. */
      if (
        isCodeApiPayloadTooLargeError(error) &&
        !signal?.aborted &&
        prepared != null &&
        prepared.length > 1
      ) {
        for (const item of prepared) {
          if (!overflowed.includes(item.index)) {
            overflowed.push(item.index);
          }
        }
        prepared = undefined;
      }
      for (let index = 0; index < files.length; index++) {
        if (settled[index] === undefined && !overflowed.includes(index)) {
          settled[index] = { status: 'rejected', reason: error };
        }
      }
    }

    /* Streamed after the batch released its upload slot, since each takes one of its own. */
    for (const index of overflowed) {
      const { file, sandboxFilename, onUploadStart } = files[index];
      settled[index] = await provisionToCodeEnv({
        req,
        file,
        entity_id,
        route,
        sandboxFilename,
        signal,
        rateLimitBudget,
        onUploadStart,
      }).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason: unknown) => ({ status: 'rejected' as const, reason }),
      );
    }
    return settled.map(
      (result) =>
        result ?? {
          status: 'rejected',
          reason: new Error('Code upload batch left a file unsettled'),
        },
    );
  }

  /**
   * Provisions a file to the vector DB for file_search/RAG.
   * Gets the file from our storage and uploads vectors/embeddings.
   *
   * @param {object} params
   * @param {object} params.req - Express request object
   * @param {import('librechat-data-provider').TFile} params.file - The file record from DB
   * @param {string} [params.entity_id] - Optional entity ID (agent_id)
   * @param {import('stream').Readable} [params.existingStream] - Pre-fetched download stream (avoids duplicate storage fetch)
   * @returns {Promise<{ embedded: boolean, fileUpdate: object | null }>} Result with deferred DB update
   */
  async function provisionToVectorDB({
    req,
    file,
    entity_id,
    existingStream,
    onUploadStart,
    signal,
  }: {
    req: ServerRequest;
    file: TFile;
    entity_id?: string;
    existingStream?: Readable;
    signal?: AbortSignal;
    onUploadStart?: FileStorageUploadObserver;
  }): Promise<{ embedded: boolean; fileUpdate: { file_id: string; embedded?: boolean } | null }> {
    /* Unique per attempt: two concurrent requests provisioning the same file_id would
     * otherwise share one path, and the first to finish unlinks it while the second is
     * still streaming into uploadVectors. */
    const tmpPath = path.join(
      os.tmpdir(),
      capFileName(`provision-${file.file_id}-${randomUUID()}${path.extname(file.filename)}`),
    );

    try {
      signal?.throwIfAborted();
      let stream: Readable | undefined = existingStream;
      if (!stream) {
        stream = (await getStorageStream(file, req, signal)) ?? undefined;
        if (!stream) {
          throw new Error(
            `Cannot provision file "${file.filename}" to vector DB: storage source "${file.source}" does not support download streams`,
          );
        }
      }

      // uploadVectors expects a file-like object with a `path` property for fs.createReadStream.
      // Since we're provisioning from storage (not a multer upload), we stream to a temp file first.
      await pipeline(stream, fs.createWriteStream(tmpPath), { signal });

      const tempFile = {
        path: tmpPath,
        originalname: file.filename,
        mimetype: file.type,
        size: file.bytes,
      };

      const embeddingResult = await uploadVectors({
        req,
        file: tempFile,
        file_id: file.file_id,
        entity_id,
        signal,
        onUploadStart,
      });

      const embedded = embeddingResult?.embedded ?? false;

      logger.debug(
        `[provisionToVectorDB] Provisioned file "${file.filename}" (${file.file_id}) to vector DB, embedded=${embedded}`,
      );

      return {
        embedded,
        fileUpdate: embedded ? { file_id: file.file_id, embedded } : null,
      };
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Batch-check code env file liveness by `storage_session_id`.
   * Groups files by session, makes one API call per session.
   *
   * @param {object} params
   * @param {import('librechat-data-provider').TFile[]} params.files - Files with metadata.codeEnvRef
   * @param {string} [params.apiKey] - Pre-loaded legacy CODE_API_KEY, when configured
   * @param {object} [params.req] - Request used to mint JWT code auth, when enabled
   * @param {number} [params.staleSafeWindowMs=21600000] - Skip the live check if the file was provisioned to the code env within this window (default 6h)
   * @returns {Promise<Set<string>>} file_ids that are not known to be expired: confirmed
   *   alive, within the safe window, or unverifiable because the probe itself failed
   */
  /** A definitive not-found from the Code API, as opposed to a transient probe failure. */
  function isSessionNotFound(error: unknown): boolean {
    const { response, status } = (error ?? {}) as {
      response?: { status?: number };
      status?: number;
    };
    return (response?.status ?? status) === 404;
  }

  async function checkSessionsAlive({
    files,
    apiKey,
    req,
    staleSafeWindowMs = 6 * 60 * 60 * 1000,
    baseURL: routeBaseURL,
    routeKey,
    executionProfile,
    bridgeWorkerId,
  }: {
    files: TFile[];
    apiKey?: string;
    req?: TurnCaller;
    staleSafeWindowMs?: number;
    baseURL?: string;
    routeKey?: string;
    executionProfile?: CodeExecutionContext['executionProfile'];
    bridgeWorkerId?: string;
  }): Promise<Set<string>> {
    const aliveFileIds = new Set<string>();
    const now = Date.now();

    /* Group by session AND resource identity, skipping recently-updated files. Codeapi
     * reconstructs the session key from kind and id for shared kinds, so a probe that
     * omits them asks about the requester's own bucket and 404s on a live agent
     * session, which reads here as expiry and forces a needless re-upload. */
    const sessionGroups = new Map<
      string,
      {
        session_id: string;
        identity: CodeEnvIdentity;
        entries: Array<{ file_id: string; remoteFileId: string; content?: CodeEnvRefContent }>;
      }
    >();
    /** Snapshots whose stored bytes must be proven; an unanswered probe proves nothing. */
    const proofRequired = new Set<string>();

    for (const file of files) {
      const snapshot = file.context === FileContext.execute_code_snapshot;
      const pointer =
        routeKey != null ? codeEnvRefForRoute(file, routeKey) : file.metadata?.codeEnvRef;
      const ref = snapshot ? getSnapshotReceipt(file, routeKey ?? 'default') : pointer;
      if (snapshot) {
        proofRequired.add(file.file_id);
      }
      if (!ref?.storage_session_id || !ref?.file_id) {
        continue;
      }

      // Trust only the code-env upload timestamp, not `updatedAt` (bumped by usage,
      // e.g. updateFilesUsage on resend); a usage-touched file may still have an
      // expired sandbox session. Refs without a marker fall through to a live check.
      const provisionedAt = ref.provisionedAt ?? 0;
      if (provisionedAt && now - provisionedAt < staleSafeWindowMs) {
        aliveFileIds.add(file.file_id);
        continue;
      }

      const identity: CodeEnvIdentity = {
        kind: ref.kind,
        id: ref.id,
        ...(ref.kind === 'skill' ? { version: ref.version } : {}),
      };
      const groupKey = `${ref.storage_session_id}\0${identity.kind}\0${identity.id}\0${
        identity.version ?? ''
      }`;
      let group = sessionGroups.get(groupKey);
      if (!group) {
        group = { session_id: ref.storage_session_id, identity, entries: [] };
        sessionGroups.set(groupKey, group);
      }
      group.entries.push({
        file_id: file.file_id,
        remoteFileId: ref.file_id,
        ...(snapshot ? { content: ref.content } : {}),
      });
    }

    if (sessionGroups.size === 0) {
      return aliveFileIds;
    }
    const keepUnverified = () => {
      for (const file of files) {
        if (file?.file_id && !proofRequired.has(file.file_id)) {
          aliveFileIds.add(file.file_id);
        }
      }
      return aliveFileIds;
    };

    /* Minting can fail on its own, for example when the request carries no tenant
     * context. That is an unverifiable probe, not an expired file, so it is handled
     * like any other probe failure: every ref stays alive rather than the rejection
     * propagating out and aborting initialization for the whole turn. */
    let headers: Record<string, string> | null;
    try {
      headers = await buildSessionProbeHeaders({
        apiKey,
        req,
        routeKey,
        executionProfile,
        bridgeWorkerId,
      });
    } catch (error) {
      logger.warn(
        `[checkSessionsAlive] Could not build Code API auth headers; treating ${files.length} reference(s) as unverified: ${(error as Error).message}`,
      );
      return keepUnverified();
    }
    /* Sending a credential the route does not accept only earns a 401, so a route with
     * no usable credential this turn is left unverified without a request. */
    if (headers == null) {
      logger.debug(
        `[checkSessionsAlive] No credential this route accepts is available; treating ${files.length} reference(s) as unverified`,
      );
      return keepUnverified();
    }

    // One API call per session (in parallel)
    const baseURL = routeBaseURL ?? getCodeBaseURL();
    const sessionChecks = Array.from(sessionGroups.values()).map(
      async ({ session_id, identity, entries: fileEntries }) => {
        try {
          const response = await getAxios()({
            method: 'get',
            url: `${baseURL}/files/${session_id}`,
            params: { detail: 'summary', ...buildCodeEnvIdentityParams(identity) },
            headers,
            httpAgent: codeServerHttpAgent,
            httpsAgent: codeServerHttpsAgent,
            timeout: 5000,
          });

          const remoteFiles: unknown = response.data;
          if (!Array.isArray(remoteFiles)) {
            throw new Error('Invalid Code API session summary');
          }
          const remoteObjects = getCodeEnvSessionObjects(remoteFiles, session_id);
          for (const { file_id, remoteFileId, content } of fileEntries) {
            const remote = remoteObjects.get(remoteFileId);
            if (
              remote != null &&
              (content == null ||
                (provesStoredContent(content, remote) && checkCodeFileActive(remote.lastModified)))
            ) {
              aliveFileIds.add(file_id);
            }
          }
        } catch (error) {
          logAxiosError({
            message: `[checkSessionsAlive] Error checking session "${session_id}": ${(error as Error).message}`,
            error,
          });
          /* A 404 is the Code API answering that the session is gone, so its files are
           * expired and a replacement upload should be queued. Every other failure means
           * unknown: a timeout or 5xx would otherwise clear a live ref and force a
           * re-upload that the same outage will likely fail too. */
          if (isSessionNotFound(error)) {
            return;
          }
          for (const { file_id } of fileEntries) {
            if (!proofRequired.has(file_id)) {
              aliveFileIds.add(file_id);
            }
          }
        }
      },
    );

    await Promise.allSettled(sessionChecks);
    return aliveFileIds;
  }
  async function digestFile({
    req,
    file,
    signal,
  }: {
    req: ServerRequest;
    file: TFile;
    signal?: AbortSignal;
  }): Promise<StoredFileDigest | null> {
    const stream = await getStorageStream(file, req, signal);
    if (stream == null) {
      return null;
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const abort = () => stream.destroy(signal?.reason instanceof Error ? signal.reason : undefined);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for await (const chunk of stream) {
        const buffer: Buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        hash.update(buffer);
        bytes += buffer.byteLength;
      }
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    signal?.throwIfAborted();
    return { sha256: hash.digest('hex'), bytes };
  }

  return {
    loadCodeApiKey,
    provisionToCodeEnv,
    provisionBatchToCodeEnv,
    provisionToVectorDB,
    digestFile,
    checkSessionsAlive,
  };
}
