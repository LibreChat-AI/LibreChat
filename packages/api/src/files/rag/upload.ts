import path from 'node:path';
import FormData from 'form-data';
import { createReadStream } from 'node:fs';
import { logger } from '@librechat/data-schemas';
import { FileSources, inferMimeType } from 'librechat-data-provider';
import type { AxiosInstance } from 'axios';
import type { ReadStream } from 'node:fs';
import type { FileStorageUploadObserver } from '../operations';
import type { RagTokenSigner } from '~/crypto/jwt';
import { dispatchFileStorageOperation, isUndispatchedRequestError } from '../dispatch';
import { isStorageRefusalStatus } from '../operations';
import { getSafeErrorMetadata } from '~/utils/errors';
import { RagEmbeddingError } from './errors';

type VectorUpload = {
  req: { user: { id: string } };
  file: { path: string; originalname: string; mimetype?: string; size?: number };
  file_id: string;
  entity_id?: string;
  storageMetadata?: Record<string, unknown>;
  signal?: AbortSignal;
  onUploadStart?: FileStorageUploadObserver;
};

const SAFE_MIME_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

export interface RagFileOptions {
  filename?: string;
  contentType?: string;
}

function stripControlChars(value: string): string {
  let result = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code > 0x1f && code !== 0x7f) {
      result += char;
    }
  }
  return result;
}

/**
 * Resolves the multipart filename and Content-Type sent to the RAG API so
 * temp storage paths and unknown `mime-types` extensions do not replace the
 * original filename or resolved MIME type.
 */
export function getRagFileOptions(file: {
  path?: string;
  originalname?: string;
  mimetype?: string;
}): RagFileOptions {
  const rawName = stripControlChars((file.originalname ?? '').split(/[\\/]/).pop() ?? '').trim();
  let filename: string | undefined;
  if (rawName && rawName !== '.' && rawName !== '..') {
    filename = rawName;
  } else if (file.path) {
    filename = path.basename(file.path);
  }

  const inferred = inferMimeType(filename ?? '', file.mimetype ?? '');
  const baseType = inferred.split(';', 1)[0].trim().toLowerCase();
  const contentType = SAFE_MIME_TYPE.test(baseType) ? baseType : undefined;

  return {
    ...(filename ? { filename } : {}),
    ...(contentType ? { contentType } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Legacy status/known_type flags do not prove rollback completed or that inserts never began. */
function confirmEmbedding(data: unknown, fileId: string): void {
  if (isRecord(data)) {
    if (
      data.status === false &&
      data.file_id === fileId &&
      isRecord(data.error) &&
      data.error.code === 'RAG_EMBEDDING_REFUSED' &&
      data.error.side_effects === 'none'
    ) {
      throw new RagEmbeddingError('RAG_EMBEDDING_REFUSED', { fileRefused: true });
    }
    if (
      data.status === true &&
      data.known_type === true &&
      !('error' in data) &&
      (data.file_id === undefined || data.file_id === fileId)
    ) {
      return;
    }
    if (data.status === false && data.file_id === fileId) {
      throw new RagEmbeddingError('RAG_EMBEDDING_OUTCOME_UNKNOWN', { answered: true });
    }
  }
  throw new RagEmbeddingError('RAG_EMBEDDING_OUTCOME_UNKNOWN');
}

/** Refusal statuses about the file sent. The others concern access, routing or load. */
const FILE_REFUSAL_STATUSES = new Set<unknown>([400, 413, 415, 422]);

/**
 * `/embed` answers with these statuses while it checks or reads the file, before it writes any
 * vectors. A failure while writing comes back as a 5xx or as a 200 with `status: false`.
 */
function httpFailure(status: unknown): RagEmbeddingError {
  return new RagEmbeddingError(
    isStorageRefusalStatus(status) ? 'RAG_EMBEDDING_REFUSED' : 'RAG_EMBEDDING_OUTCOME_UNKNOWN',
    { fileRefused: FILE_REFUSAL_STATUSES.has(status) },
  );
}

function getResponseStatus(error: unknown): unknown {
  return isRecord(error) && isRecord(error.response) ? error.response.status : undefined;
}

/** HTTP clients and credentials are supplied by the host, not application singletons. */
export function createVectorFileUploader({
  baseUrl,
  httpClient,
  generateToken,
}: {
  baseUrl?: string;
  httpClient: Pick<AxiosInstance, 'post'>;
  generateToken: RagTokenSigner;
}): (params: VectorUpload) => Promise<{
  bytes?: number;
  filename: string;
  filepath: FileSources;
  embedded: boolean;
}> {
  return async ({ req, file, file_id, entity_id, storageMetadata, signal, onUploadStart }) => {
    let stream: ReadStream | undefined;
    try {
      if (!baseUrl) throw new RagEmbeddingError('RAG_EMBEDDING_OUTCOME_UNKNOWN');
      const token = await generateToken(req.user.id, entity_id);
      const body = new FormData();
      body.append('file_id', file_id);
      stream = createReadStream(file.path);
      body.append('file', stream, getRagFileOptions(file));
      if (entity_id) body.append('entity_id', entity_id);
      if (storageMetadata) body.append('storage_metadata', JSON.stringify(storageMetadata));

      return await dispatchFileStorageOperation(onUploadStart, async () => {
        try {
          const response = await httpClient.post<unknown>(`${baseUrl}/embed`, body, {
            ...(signal ? { signal } : {}),
            headers: {
              Authorization: `Bearer ${token}`,
              accept: 'application/json',
              ...body.getHeaders(),
            },
          });
          if (
            !Number.isInteger(response.status) ||
            response.status < 200 ||
            response.status >= 300
          ) {
            throw httpFailure(response.status);
          }
          confirmEmbedding(response.data, file_id);
          return {
            bytes: file.size,
            filename: file.originalname,
            filepath: FileSources.vectordb,
            embedded: true,
          };
        } catch (error) {
          logger.error('[uploadVectors] Embedding was not confirmed', getSafeErrorMetadata(error));
          // Upstream errors can contain document text, credentials or SQL, including in causes.
          if (error instanceof RagEmbeddingError) throw error;
          if (isUndispatchedRequestError(error)) {
            throw new RagEmbeddingError('RAG_EMBEDDING_REFUSED');
          }
          throw httpFailure(getResponseStatus(error));
        }
      });
    } catch (error) {
      if (error instanceof RagEmbeddingError) throw error;
      logger.error('[uploadVectors] Embedding setup failed', getSafeErrorMetadata(error));
      throw new RagEmbeddingError('RAG_EMBEDDING_OUTCOME_UNKNOWN');
    } finally {
      stream?.destroy();
    }
  };
}
