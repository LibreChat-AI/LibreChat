import {
  CHANNEL_RUN_REFUSALS,
  CHANNEL_SIGN_IN_REQUIRED,
  CHANNEL_RUN_MAX_JSON_BYTES,
} from 'librechat-data-provider';
import type { ChannelRunRefusal } from 'librechat-data-provider';

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code = '',
    /** Where the user can fix the failure. Untrusted: check it before showing it. */
    readonly url?: string,
  ) {
    super(`Channel service returned HTTP ${status}`);
  }
}

/** Expected stale/authorization failures may be acknowledged privately; outages must propagate. */
export function expectedServiceFailure(error: unknown): boolean {
  return error instanceof ServiceError && [400, 403, 404, 409, 410].includes(error.status);
}

export interface ServiceConnection {
  LIBRECHAT_INTERNAL_URL: string;
  CHANNEL_SERVICE_TOKEN: string;
  CHANNEL_TENANT_ID?: string;
  API_CALL_TIMEOUT_MS: number;
}

export async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Remote response exceeds size limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Why LibreChat will not start this run, however often it is asked; nothing when a later try may
 * succeed. Outages, conflicts and limits pass, and the next claim settles a run that lost its key.
 * A changed request does not pass: an earlier start is stored under this run's key, and telling
 * LibreChat of the refusal gives back that response instead of ending the run.
 */
export function lastingRefusal(error: unknown): ChannelRunRefusal | undefined {
  if (!(error instanceof ServiceError) || error.status >= 500) return;
  const known = CHANNEL_RUN_REFUSALS.find((code) => code === error.code);
  if (known || error.code === requestChanged) return known ?? 'start_refused';
  if (error.code !== keyChanged && [400, 402, 403].includes(error.status)) return 'start_refused';
}

/** LibreChat's refusals of an admission that sending the event again does not change. */
export const ADMISSION_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_channel_event',
  'channel_actor_mismatch',
  'channel_thread_context_disabled',
]);
const keyChanged = 'api_key_authority_changed';
const requestChanged = 'idempotency_conflict';
/** Refusals a caller may act on; any other code stays hidden. */
const namedLimits = new Set(['token_balance', 'concurrent_runs_exceeded', 'rate_limit_exceeded']);
/** Why a public step of a private run was refused, or why its answer is not posted. */
const namedPrivacy = new Set([
  'private_run',
  'run_already_posted',
  'run_post_failed',
  'run_answer_gone',
  'channel_action_forbidden',
  'channel_authority_changed',
  'channel_run_interrupted',
]);
/** Why a file of an answer cannot be sent, however often it is asked for. */
export const FILE_REFUSALS: ReadonlySet<string> = new Set([
  'artifact_unavailable',
  'artifact_changed',
  'artifact_too_large',
]);
const namedRefusals = new Set<string>([keyChanged, requestChanged, ...CHANNEL_RUN_REFUSALS]);

export class ServiceClient {
  private readonly base: string;
  constructor(
    protected readonly connection: ServiceConnection,
    private readonly transport: typeof fetch = fetch,
  ) {
    this.base = connection.LIBRECHAT_INTERNAL_URL.replace(/\/$/, '');
  }

  protected async raw(
    path: string,
    body: object | undefined,
    signal?: AbortSignal,
    key = this.connection.CHANNEL_SERVICE_TOKEN,
    requestKey?: string,
    timeout = this.connection.API_CALL_TIMEOUT_MS,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    };
    if (this.connection.CHANNEL_TENANT_ID && this.connection.CHANNEL_TENANT_ID !== '_')
      headers['X-Tenant-Id'] = this.connection.CHANNEL_TENANT_ID;
    if (requestKey) headers['Idempotency-Key'] = requestKey;
    return this.transport(this.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
    });
  }

  protected async rawBinary(
    path: string,
    body: Uint8Array,
    extraHeaders: Record<string, string>,
    signal?: AbortSignal,
    timeout = Math.max(this.connection.API_CALL_TIMEOUT_MS, 30_000),
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.connection.CHANNEL_SERVICE_TOKEN}`,
      'Content-Type': 'application/octet-stream',
      ...extraHeaders,
    };
    if (this.connection.CHANNEL_TENANT_ID && this.connection.CHANNEL_TENANT_ID !== '_')
      headers['X-Tenant-Id'] = this.connection.CHANNEL_TENANT_ID;
    return this.transport(this.base + path, {
      method: 'POST',
      headers,
      body: Buffer.from(body),
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
    });
  }

  protected async decode<T>(response: Response, empty?: T): Promise<T> {
    if (response.status === 204 && empty !== undefined) return empty;
    const bytes = await boundedBody(response, response.ok ? CHANNEL_RUN_MAX_JSON_BYTES : 64 * 1024);
    if (!response.ok) {
      let code = '';
      let url: string | undefined;
      try {
        const { error, url: link }: { error?: string | { code?: string }; url?: unknown } =
          JSON.parse(bytes.toString());
        const name = (typeof error === 'object' ? error.code : error) ?? '';
        if (
          (response.status === 403 && name === 'channel_link_required') ||
          (response.status === 409 && name === 'trace_unavailable') ||
          (response.status === 409 && name === 'event_conflict') ||
          (response.status === 409 && FILE_REFUSALS.has(name)) ||
          (response.status === 409 && name === 'run_action_unavailable') ||
          ([403, 409].includes(response.status) && namedPrivacy.has(name)) ||
          (response.status === 429 && namedLimits.has(name)) ||
          (response.status < 500 && (namedRefusals.has(name) || ADMISSION_REFUSALS.has(name)))
        )
          code = name;
        if (
          response.status === 403 &&
          name === CHANNEL_SIGN_IN_REQUIRED &&
          typeof link === 'string'
        ) {
          code = name;
          url = link;
        }
      } catch {
        /* Untrusted error bodies are never exposed. */
      }
      throw new ServiceError(response.status, code, url);
    }
    try {
      const value: T = JSON.parse(bytes.toString());
      return value;
    } catch {
      throw new Error('Invalid channel service response');
    }
  }

  async request<T>(path: string, body?: object, signal?: AbortSignal, empty?: T): Promise<T> {
    return this.decode<T>(await this.raw(path, body, signal), empty);
  }
}
