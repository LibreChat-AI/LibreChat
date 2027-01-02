import fetch from 'node-fetch';
import type { ServerRequest } from '~/types';
import { runGuardedEncode } from '~/files/encode/memoryGuard';
import { DocumentServiceError } from '~/files/upload/errors';
import { configuredRequestBudget } from '~/utils/timeouts';
import { createSSRFSafeAgents } from '~/auth/agent';
import { readPdfPages } from '~/files/validation';
import { isBinaryBuffer } from '~/skills/binary';

export class FileInputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code:
      | 'invalid_file_input'
      | 'file_check_unavailable'
      | 'file_storage_unavailable' = 'invalid_file_input',
  ) {
    super(message);
  }
}

/** Whether a request names a file that is gone, or that its caller may not read. */
export const isMissingFileInput = (error: unknown): boolean =>
  error instanceof FileInputError && error.status === 404;

/** The server could not look at a PDF, which says nothing about the file. */
export const uncheckedPdf = (): FileInputError =>
  new FileInputError(
    'The PDF could not be checked right now. Try again.',
    503,
    'file_check_unavailable',
  );

/** Mirrors the Responses maximum combined file input size. Operator limits can lower it. */
export const MAX_REMOTE_DOCUMENT_BYTES = 50 * 1024 * 1024;

export function hasNonPersistableDocumentUrl(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  return input.some((item) => {
    const content = item?.content;
    return (
      Array.isArray(content) &&
      content.some((part) => {
        if (part?.type !== 'input_file' || part.file_url === undefined) return false;
        try {
          if (typeof part.file_url !== 'string') return true;
          const url = new URL(part.file_url);
          return !!(url.search || url.username || url.password || url.hash);
        } catch {
          return true;
        }
      })
    );
  });
}

export function parseRemoteDocumentUrl(value: unknown, origins?: readonly (string | undefined)[]) {
  let url: URL;
  try {
    if (typeof value !== 'string' || value.length > 16_384) throw Error();
    url = new URL(value);
  } catch {
    throw new FileInputError('Invalid document URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new FileInputError(
      'Document URLs require HTTPS and cannot contain credentials or fragments.',
    );
  }
  if (!origins?.includes(url.origin)) {
    throw new FileInputError('This document origin is not enabled.');
  }
  return url;
}

/** The caller supplies the remaining byte budget for the whole request. Never give the HTTP
 * transport original request headers or private-address exemptions, including on worker retries. */
export async function readRemoteDocument(
  url: URL,
  req: ServerRequest,
  maxBytes: number,
  acceptsType: (type: string) => boolean,
  signal?: AbortSignal,
): Promise<{ type: string; bytes: number; content: string }> {
  if (maxBytes < 1)
    throw new FileInputError('Document input exceeds the configured size limit.', 413);
  const { type, buffer } = await runGuardedEncode(maxBytes, async () => {
    if (signal?.aborted) {
      if (signal.reason?.name === 'TimeoutError')
        throw new FileInputError('Document download timed out.', 408);
      throw new FileInputError('Document request cancelled.');
    }
    const { httpsAgent, httpAgent } = createSSRFSafeAgents(null, null, { blockLiteralHosts: true });
    const budget = configuredRequestBudget(req.config, 'fileFetchMs', signal);
    try {
      const response = await fetch(url, {
        agent: httpsAgent,
        redirect: 'error',
        compress: false,
        headers: { 'Accept-Encoding': 'identity' },
        size: maxBytes,
        signal: budget.signal,
      });
      if (response.status !== 200) throw new FileInputError('Document download failed.');
      const encoding = response.headers.get('content-encoding');
      if (encoding && encoding.toLowerCase() !== 'identity') {
        throw new FileInputError('Compressed document transfers are unsupported.');
      }
      if (Number(response.headers.get('content-length')) > maxBytes) {
        throw new FileInputError('Document input exceeds the configured size limit.', 413);
      }
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (type !== 'application/pdf' && !type?.startsWith('text/')) {
        throw new FileInputError('Remote document URLs must serve PDF or text content.');
      }
      if (!acceptsType(type))
        throw new FileInputError('Remote document type is disallowed for the configured endpoint.');
      const buffer = await response.buffer();
      if (buffer.length > maxBytes)
        throw new FileInputError('Document input exceeds the configured size limit.', 413);
      if (!buffer.length) throw new FileInputError('Remote document is empty.');
      if (type === 'application/pdf' && !buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
        throw new FileInputError('Remote content does not match the PDF media type.');
      }
      if (type.startsWith('text/') && isBinaryBuffer(buffer)) {
        throw new FileInputError('Remote text document contains binary data.');
      }
      return { type, buffer };
    } catch (error) {
      if (error instanceof FileInputError) throw error;
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError')
        throw new FileInputError('Document request cancelled.', 400);
      if (budget.signal.aborted) throw new FileInputError('Document download timed out.', 408);
      if (error && typeof error === 'object' && 'type' in error && error.type === 'max-size') {
        throw new FileInputError('Document input exceeds the configured size limit.', 413);
      }
      // Transport errors can contain the caller's signed query, hostname or resolved address.
      throw new FileInputError('Document download failed.');
    } finally {
      httpAgent.destroy();
      httpsAgent.destroy();
    }
  });
  if (type === 'application/pdf') {
    const limits = req.config?.fileConfig?.pdfPageCount;
    const pages = await readPdfPages(buffer, limits).catch((error) => {
      throw error instanceof DocumentServiceError ? uncheckedPdf() : error;
    });
    if (!pages) {
      throw new FileInputError('Remote PDF is invalid.');
    }
  }
  if (signal?.aborted) throw new FileInputError('Document request cancelled.');
  return { type, bytes: buffer.length, content: buffer.toString('base64') };
}
