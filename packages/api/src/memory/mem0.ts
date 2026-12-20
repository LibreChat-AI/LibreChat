import { logger } from '@librechat/data-schemas';
import { resolveConfigSecret } from '~/admin/secrets';
import { getSafeErrorMetadata } from '~/utils/errors';

const MAX_BODY_CHARS = 1_048_576;
const MAX_ID_LENGTH = 128;
const MAX_SCOPE_LENGTH = 256;
const MAX_QUERY_LENGTH = 10_000;
const MAX_TEXT_LENGTH = 100_000;
const MAX_MESSAGES = 20;

export interface MemoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface MemoryRecord {
  id: string;
  text: string;
  userId: string;
  agentId?: string;
  score?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type MemoryFailureCode =
  | 'timeout'
  | 'unavailable'
  | 'invalid_response'
  | 'rejected'
  | 'not_found';

export type MemoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: MemoryFailureCode } };

export interface MemoryQuery {
  userId: string;
  agentId?: string;
}

export interface MemoryProvider {
  search(
    input: MemoryQuery & { query: string; limit?: number; threshold?: number },
  ): Promise<MemoryResult<MemoryRecord[]>>;
  add(input: MemoryQuery & { messages: MemoryMessage[] }): Promise<MemoryResult<MemoryRecord[]>>;
  update(input: MemoryQuery & { id: string; text: string }): Promise<MemoryResult<MemoryRecord>>;
  delete(input: MemoryQuery & { id: string }): Promise<MemoryResult<true>>;
  getAll(input: MemoryQuery & { limit?: number }): Promise<MemoryResult<MemoryRecord[]>>;
  deleteAll(input: MemoryQuery): Promise<MemoryResult<true>>;
}

interface Mem0ProviderConfig {
  apiUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  retries?: number;
  limit?: number;
  threshold?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

type CallOutcome<T> = {
  result: MemoryResult<T>;
  retry: boolean;
};

/** Decrypts a stored `memory.mem0.apiKey` the same way other config secrets are read. */
export function resolveMem0ApiKey(value?: string): string | undefined {
  const resolved = resolveConfigSecret(value);
  return resolved?.trim() ? resolved.trim() : undefined;
}

function fail<T>(code: MemoryFailureCode): MemoryResult<T> {
  return { ok: false, error: { code } };
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function readRecord(value: unknown): MemoryRecord | undefined {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const id = readString(record, 'id');
  const text =
    readString(record, 'memory') ?? readString(record, 'data') ?? readString(record, 'text');
  const userId = readString(record, 'user_id');
  if (!id || !text || !userId) {
    return undefined;
  }
  const agentId = readString(record, 'agent_id');
  const createdAt = readString(record, 'created_at');
  const updatedAt = readString(record, 'updated_at');
  const score = typeof record.score === 'number' ? record.score : undefined;
  return {
    id,
    text,
    userId,
    ...(agentId ? { agentId } : {}),
    ...(score != null ? { score } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function readRecords(body: unknown): MemoryRecord[] | undefined {
  let list: unknown[] | undefined;
  if (Array.isArray(body)) {
    list = body;
  } else if (
    body != null &&
    typeof body === 'object' &&
    Array.isArray((body as { results?: unknown }).results)
  ) {
    list = (body as { results: unknown[] }).results;
  }
  if (!list) {
    return undefined;
  }
  return list.flatMap((item) => {
    if (
      item != null &&
      typeof item === 'object' &&
      (item as { event?: unknown }).event === 'DELETE'
    ) {
      return [];
    }
    const record = readRecord(item);
    return record ? [record] : [];
  });
}

/** Cloud add returns a queued event instead of the stored memories. */
function isPending(body: unknown): boolean {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return false;
  }
  const record = body as { status?: unknown; event_id?: unknown };
  return record.status === 'PENDING' && typeof record.event_id === 'string';
}

function inScope(record: MemoryRecord, query: MemoryQuery): boolean {
  if (record.userId !== query.userId) {
    return false;
  }
  if (query.agentId) {
    return record.agentId === query.agentId;
  }
  return record.agentId == null;
}

function scopeOf(input: { userId?: string; agentId?: string }): MemoryQuery | undefined {
  const userId = input.userId?.trim() ?? '';
  const agentId = input.agentId?.trim() ?? '';
  if (!isScopeId(userId) || (agentId !== '' && !isScopeId(agentId))) {
    return undefined;
  }
  return { userId, ...(agentId ? { agentId } : {}) };
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) {
      return true;
    }
  }
  return false;
}

function isScopeId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SCOPE_LENGTH && !hasControl(value);
}

function memoryId(value: string | undefined): string | undefined {
  const id = value?.trim() ?? '';
  if (!id || id.length > MAX_ID_LENGTH || hasControl(id) || id.includes('/') || id.includes('\\')) {
    return undefined;
  }
  return id;
}

function endpoint(root: URL, path: string): string {
  return new URL(path.replace(/^\//, ''), root).toString();
}

function rootUrl(apiUrl: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined;
  }
  if (url.username || url.password) {
    return undefined;
  }
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

/**
 * Mem0 client. Every call sends the authenticated user id.
 * `api.mem0.ai` uses the cloud API. Any other host uses the self-hosted server.
 * `shortcut: OSS DELETE /memories requires a Mem0 admin key, a per-user key is rejected.`
 */
export function createMem0Provider(config: Mem0ProviderConfig): MemoryProvider | undefined {
  const parsed = rootUrl(config.apiUrl.trim());
  if (!parsed) {
    return undefined;
  }
  const root: URL = parsed;
  const platform = root.hostname === 'api.mem0.ai';
  const apiKey = resolveMem0ApiKey(config.apiKey);
  const timeoutMs = config.timeoutMs ?? 3_000;
  const retries = config.retries ?? 1;
  const defaultLimit = config.limit ?? 10;
  const defaultThreshold = config.threshold;
  const fetchImpl = config.fetch ?? fetch;

  async function call<T>(
    operation: string,
    path: string,
    init: RequestInit & { idempotent?: boolean },
    read: (body: unknown, status: number) => MemoryResult<T> | undefined,
  ): Promise<MemoryResult<T>> {
    const attempts = Math.max(0, retries) + 1;
    let last: MemoryResult<T> = fail('unavailable');
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const outcome = await once(operation, path, init, read);
      last = outcome.result;
      if (outcome.result.ok || !outcome.retry || attempt === attempts) {
        return outcome.result;
      }
    }
    return last;
  }

  async function once<T>(
    operation: string,
    path: string,
    init: RequestInit & { idempotent?: boolean },
    read: (body: unknown, status: number) => MemoryResult<T> | undefined,
  ): Promise<CallOutcome<T>> {
    const { idempotent, headers, ...request } = init;
    const controller = new AbortController();
    let rejectTimeout: (error: Error) => void = () => undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    const timer = setTimeout(() => {
      controller.abort();
      rejectTimeout(new DOMException('The operation was aborted', 'AbortError'));
    }, timeoutMs);
    const auth: Record<string, string> = {};
    if (apiKey) {
      if (platform) {
        auth.authorization = `Token ${apiKey}`;
      } else {
        auth['x-api-key'] = apiKey;
      }
    }
    const pending = fetchImpl(endpoint(root, path), {
      ...request,
      redirect: 'error',
      signal: controller.signal,
      headers: {
        ...headers,
        accept: 'application/json',
        ...(request.body != null ? { 'content-type': 'application/json' } : {}),
        ...auth,
      },
    });
    void pending.catch(() => undefined);
    try {
      const response = await Promise.race([pending, expired]);
      if (controller.signal.aborted) {
        return { result: fail('timeout'), retry: false };
      }
      const retry = response.status === 429 || (idempotent === true && response.status >= 500);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        let code: 'not_found' | 'unavailable' | 'rejected' = 'rejected';
        if (response.status === 404) {
          code = 'not_found';
        } else if (response.status >= 500 || response.status === 429) {
          code = 'unavailable';
        }
        logger.warn('[mem0] request failed', { operation, code, status: response.status });
        return { result: fail(code), retry: code === 'not_found' ? false : retry };
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_BODY_CHARS) {
        void response.body?.cancel().catch(() => undefined);
        return { result: fail('invalid_response'), retry: false };
      }
      const text = await response.text();
      if (text.length > MAX_BODY_CHARS) {
        return { result: fail('invalid_response'), retry: false };
      }
      const body = text.trim() === '' ? undefined : parseJson(text);
      if (text.trim() !== '' && body === undefined) {
        return { result: fail('invalid_response'), retry: false };
      }
      const parsed = read(body, response.status);
      if (!parsed) {
        return { result: fail('invalid_response'), retry: false };
      }
      return { result: parsed, retry: false };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      logger.warn('[mem0] request failed', {
        operation,
        code: timedOut ? 'timeout' : 'unavailable',
        ...getSafeErrorMetadata(error),
      });
      return { result: fail(timedOut ? 'timeout' : 'unavailable'), retry: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async function owned(query: MemoryQuery, id: string): Promise<MemoryResult<MemoryRecord>> {
    return call(
      'get',
      platform ? `v1/memories/${encodeURIComponent(id)}/` : `memories/${encodeURIComponent(id)}`,
      { method: 'GET', idempotent: true },
      (body) => {
        const record = readRecord(body);
        if (!record) {
          return undefined;
        }
        if (!inScope(record, query)) {
          return fail('rejected');
        }
        return { ok: true, value: record };
      },
    );
  }

  return {
    async search(input) {
      const query = scopeOf(input);
      const text = input.query.trim();
      if (!query || !text || text.length > MAX_QUERY_LENGTH) {
        return fail('rejected');
      }
      const limit = input.limit ?? defaultLimit;
      const threshold = input.threshold ?? defaultThreshold;
      return call(
        'search',
        platform ? 'v3/memories/search/' : 'search',
        {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            query: text,
            filters: {
              user_id: query.userId,
              ...(query.agentId ? { agent_id: query.agentId } : {}),
            },
            top_k: limit,
            ...(threshold != null ? { threshold } : {}),
          }),
        },
        (body) => {
          const records = readRecords(body);
          return records
            ? { ok: true, value: records.filter((record) => inScope(record, query)) }
            : undefined;
        },
      );
    },

    async add(input) {
      const query = scopeOf(input);
      const messages = normalizeMessages(input.messages);
      if (!query || !messages) {
        return fail('rejected');
      }
      return call(
        'add',
        platform ? 'v3/memories/add/' : 'memories',
        {
          method: 'POST',
          body: JSON.stringify({
            messages,
            user_id: query.userId,
            ...(query.agentId ? { agent_id: query.agentId } : {}),
            infer: true,
          }),
        },
        (body) => {
          if (isPending(body)) {
            return { ok: true, value: [] };
          }
          const records = readRecords(body);
          return records
            ? { ok: true, value: records.filter((record) => inScope(record, query)) }
            : undefined;
        },
      );
    },

    async update(input) {
      const query = scopeOf(input);
      const id = memoryId(input.id);
      const text = input.text.trim();
      if (!query || !id || !text || text.length > MAX_TEXT_LENGTH) {
        return fail('rejected');
      }
      const current = await owned(query, id);
      if (!current.ok) {
        return current;
      }
      return call(
        'update',
        platform ? `v1/memories/${encodeURIComponent(id)}/` : `memories/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ text }),
        },
        () => ({
          ok: true,
          value: { ...current.value, text },
        }),
      );
    },

    async delete(input) {
      const query = scopeOf(input);
      const id = memoryId(input.id);
      if (!query || !id) {
        return fail('rejected');
      }
      const current = await owned(query, id);
      if (!current.ok) {
        return current;
      }
      return call(
        'delete',
        platform ? `v1/memories/${encodeURIComponent(id)}/` : `memories/${encodeURIComponent(id)}`,
        { method: 'DELETE', idempotent: true },
        () => ({ ok: true, value: true }),
      );
    },

    async getAll(input) {
      const query = scopeOf(input);
      if (!query) {
        return fail('rejected');
      }
      const params = new URLSearchParams({ user_id: query.userId });
      if (query.agentId) {
        params.set('agent_id', query.agentId);
      }
      const limit = input.limit ?? defaultLimit;
      if (platform) {
        return call(
          'getAll',
          `v3/memories/?page_size=${limit}`,
          {
            method: 'POST',
            idempotent: true,
            body: JSON.stringify({
              filters: {
                user_id: query.userId,
                ...(query.agentId ? { agent_id: query.agentId } : {}),
              },
            }),
          },
          (body) => {
            const records = readRecords(body);
            return records
              ? { ok: true, value: records.filter((record) => inScope(record, query)) }
              : undefined;
          },
        );
      }
      params.set('top_k', String(limit));
      return call(
        'getAll',
        `memories?${params.toString()}`,
        { method: 'GET', idempotent: true },
        (body) => {
          const records = readRecords(body);
          return records
            ? { ok: true, value: records.filter((record) => inScope(record, query)) }
            : undefined;
        },
      );
    },

    async deleteAll(input) {
      const query = scopeOf(input);
      if (!query) {
        return fail('rejected');
      }
      const params = new URLSearchParams({ user_id: query.userId });
      if (query.agentId) {
        params.set('agent_id', query.agentId);
      }
      return call(
        'deleteAll',
        platform ? `v1/memories/?${params.toString()}` : `memories?${params.toString()}`,
        { method: 'DELETE', idempotent: true },
        () => ({ ok: true, value: true }),
      );
    },
  };
}

function normalizeMessages(messages: MemoryMessage[] | undefined): MemoryMessage[] | undefined {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    return undefined;
  }
  const normalized: MemoryMessage[] = [];
  for (const message of messages) {
    const content = message?.content?.trim() ?? '';
    if (
      (message?.role !== 'user' && message?.role !== 'assistant') ||
      !content ||
      content.length > MAX_TEXT_LENGTH
    ) {
      return undefined;
    }
    normalized.push({ role: message.role, content });
  }
  return normalized;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
