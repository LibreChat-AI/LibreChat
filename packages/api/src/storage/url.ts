import { Transform } from 'stream';
import { Agent, buildConnector, fetch } from 'undici';
import type { Dispatcher, Response } from 'undici';
import type { TransformCallback } from 'stream';
import { createSSRFSafeProxyAgent, createSSRFSafeUndiciConnect } from '~/auth/agent';
import { getOutboundDispatcher } from '~/utils/proxy';
import { isSSRFTarget } from '~/auth/domain';

export const DEFAULT_REMOTE_FILE_FETCH_TIMEOUT_MS: number = 15000;
export const DEFAULT_REMOTE_FILE_FETCH_MAX_BYTES: number = 512 * 1024 * 1024;

const REMOTE_FILE_PROTOCOLS = new Set(['http:', 'https:']);

type HeaderGetter = {
  get: (name: string) => string | null;
};

type HeaderRecord = Record<string, string | string[] | number | undefined>;

export type RemoteFileHeaders = HeaderGetter | HeaderRecord;

function readPositiveIntEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isHeaderGetter(headers: RemoteFileHeaders): headers is HeaderGetter {
  return typeof (headers as HeaderGetter).get === 'function';
}

function getHeader(headers: RemoteFileHeaders, name: string): string | null {
  if (isHeaderGetter(headers)) {
    return headers.get(name);
  }

  const value = headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()];
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value == null ? null : String(value);
}

export function getRemoteFileFetchTimeoutMs(): number {
  return readPositiveIntEnv('REMOTE_FILE_FETCH_TIMEOUT_MS', DEFAULT_REMOTE_FILE_FETCH_TIMEOUT_MS);
}

export function getRemoteFileFetchMaxBytes(): number {
  return readPositiveIntEnv('REMOTE_FILE_FETCH_MAX_BYTES', DEFAULT_REMOTE_FILE_FETCH_MAX_BYTES);
}

export function assertRemoteFileURL(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error('Invalid remote file URL');
  }

  if (!REMOTE_FILE_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Refusing to fetch remote file over ${parsed.protocol}`);
  }

  return parsed.href;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REMOTE_FILE_REDIRECTS = 20;

function createRemoteFileDispatcher(): Agent {
  const connectRemoteFile = buildConnector(createSSRFSafeUndiciConnect());
  return new Agent({
    connect(options, callback) {
      // Literal addresses skip DNS lookup. Check here so redirects use the same rules.
      if (isSSRFTarget(options.hostname.replace(/^\[|\]$/g, ''))) {
        callback(new Error('Remote file URL targets a blocked address'), null);
        return;
      }
      connectRemoteFile(options, callback);
    },
  });
}

export interface RemoteFileDownloadDeps {
  resolveProxy?: (url: string) => string | undefined;
  transport?: typeof fetch;
  directDispatcher?: Dispatcher;
  createProxyDispatcher?: (url: string, signal: AbortSignal) => Dispatcher;
  /** The route to an origin the operator configured. */
  getTrustedDispatcher?: () => Dispatcher;
  getTimeoutMs?: () => number;
  getMaxBytes?: () => number;
}

export interface RemoteFileFetchOptions {
  /** A URL the operator configured. Its origin keeps its route; every other host is checked. */
  trustedUrl?: string;
  maxRedirects?: number;
  /** The caller's cancellation, on top of the download deadline. */
  signal?: AbortSignal;
  /** A tighter limit for one kind of file; the configured limit still applies. */
  maxBytes?: number;
}

export interface RemoteFileDownloader {
  fetchRemoteFile(input: string, options?: RemoteFileFetchOptions): Promise<Response>;
  readRemoteFileBuffer(input: string, options?: RemoteFileFetchOptions): Promise<Buffer>;
}

export function createRemoteFileDownloader({
  resolveProxy,
  transport = fetch,
  directDispatcher = createRemoteFileDispatcher(),
  createProxyDispatcher = (url, signal) => createSSRFSafeProxyAgent(url, undefined, {}, signal),
  getTrustedDispatcher = getOutboundDispatcher,
  getTimeoutMs = getRemoteFileFetchTimeoutMs,
  getMaxBytes = getRemoteFileFetchMaxBytes,
}: RemoteFileDownloadDeps = {}): RemoteFileDownloader {
  async function fetchRemoteFile(
    input: string,
    {
      trustedUrl,
      maxRedirects = MAX_REMOTE_FILE_REDIRECTS,
      signal: caller,
    }: RemoteFileFetchOptions = {},
  ): Promise<Response> {
    const deadline = AbortSignal.timeout(getTimeoutMs());
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    const trustedOrigin = trustedUrl ? new URL(trustedUrl).origin : undefined;
    let url = assertRemoteFileURL(input);
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      const trusted = new URL(url).origin === trustedOrigin ? getTrustedDispatcher() : undefined;
      const proxyUrl = trusted ? undefined : resolveProxy?.(url);
      const proxy = proxyUrl ? createProxyDispatcher(proxyUrl, signal) : undefined;
      const options: Parameters<typeof fetch>[1] = {
        dispatcher: trusted ?? proxy ?? directDispatcher,
        signal,
        redirect: 'manual',
      };
      try {
        const response = await transport(url, options);
        if (!REDIRECT_STATUSES.has(response.status)) {
          return response;
        }
        const location = response.headers.get('location');
        if (!location) return response;
        await response.body?.cancel();
        url = assertRemoteFileURL(new URL(location, url).href);
      } finally {
        if (proxy) void proxy.close().catch(() => proxy.destroy());
      }
    }
    throw new Error('Too many remote file redirects');
  }

  async function readRemoteFileBuffer(
    input: string,
    options?: RemoteFileFetchOptions,
  ): Promise<Buffer> {
    const maxBytes = Math.min(getMaxBytes(), options?.maxBytes ?? Infinity);
    const response = await fetchRemoteFile(input, options);
    try {
      if (!response.ok) throw new Error(`Failed to fetch URL: ${response.status}`);
      assertRemoteFileContentLength(response.headers, maxBytes);
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
    if (!response.body) return Buffer.alloc(0);

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          throw new Error(`Remote file response too large: ${size} bytes`);
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks, size);
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  return { fetchRemoteFile, readRemoteFileBuffer };
}

export function assertRemoteFileContentLength(
  headers: RemoteFileHeaders,
  maxBytes: number = getRemoteFileFetchMaxBytes(),
): void {
  const contentLength = Number.parseInt(getHeader(headers, 'content-length') ?? '0', 10);
  if (contentLength > maxBytes) {
    throw new Error(`Remote file response too large: ${contentLength} bytes`);
  }
}

class RemoteFileByteLimitTransform extends Transform {
  private bytes = 0;

  constructor(private readonly maxBytes: number) {
    super();
  }

  override _transform(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
    if (this.bytes > this.maxBytes) {
      callback(new Error(`Remote file response too large: ${this.bytes} bytes`));
      return;
    }

    callback(null, chunk);
  }
}

export function createRemoteFileByteLimitTransform(
  maxBytes: number = getRemoteFileFetchMaxBytes(),
): Transform {
  return new RemoteFileByteLimitTransform(maxBytes);
}
