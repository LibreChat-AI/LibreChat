import { PermissionBits } from 'librechat-data-provider';
import type {
  AgentListResponse,
  ConversationListResponse,
  TMessage,
  TModelsConfig,
  TPayload,
} from 'librechat-data-provider';
import type { ChatAbortResult, ChatStreamStatus, ChatTransport } from '../types';
import { createGenerationTransport } from './generation';
import { generationProtocolHeaders } from '../protocol';
import { createSSETransport } from './sse';

export type ChatBackendOptions = {
  /** The LibreChat server origin and optional deployment path, without `/api`. */
  baseUrl: string;
  /** Read before every request, including each stream attachment. */
  headers: () => Record<string, string>;
  /** Adds JSON fields to a send. Existing request fields take precedence. */
  extendPayload?: (payload: Readonly<TPayload>) => Record<string, unknown>;
};

export type ChatBackend = ChatTransport & {
  listConversations(cursor?: string, signal?: AbortSignal): Promise<ConversationListResponse>;
  listAgents(cursor?: string, signal?: AbortSignal): Promise<AgentListResponse>;
  listModels(endpoint?: string, signal?: AbortSignal): Promise<TModelsConfig>;
  loadMessages(conversationId: string, signal?: AbortSignal): Promise<TMessage[]>;
};

export function createChatBackend({
  baseUrl,
  headers,
  extendPayload,
}: ChatBackendOptions): ChatBackend {
  const base = baseUrl.replace(/\/+$/, '');
  const path = `${base}/api/agents/chat`;
  async function request<T>(url: string, body?: string, signal?: AbortSignal): Promise<T> {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...headers(),
        ...generationProtocolHeaders(),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body,
      signal,
    }).catch((error: unknown) => {
      if (signal?.aborted || !(error instanceof TypeError)) throw error;
      throw Object.assign(new Error('Chat network request failed'), {
        cause: error,
        code: 'ERR_NETWORK',
      });
    });
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => undefined);
      throw Object.assign(new Error(`Chat request failed (${response.status})`), {
        response: { status: response.status, data, headers: Object.fromEntries(response.headers) },
      });
    }
    return response.json();
  }
  const bodies = new WeakMap<TPayload, string>();
  const transport = createGenerationTransport({
    baseUrl: base,
    wire: () => createSSETransport({ headers }),
    start: ({ payload }, options) => {
      let body = bodies.get(payload);
      if (body === undefined) {
        body = JSON.stringify({ ...extendPayload?.({ ...payload }), ...payload });
        bodies.set(payload, body);
      }
      return request(
        `${path}/${encodeURIComponent(payload.endpoint ?? '')}`,
        body,
        options?.signal,
      );
    },
    getStatus: (id) => request<ChatStreamStatus>(`${path}/status/${encodeURIComponent(id)}`),
    abort: ({ chatId, streamId, generationCreatedAt }) =>
      request<ChatAbortResult>(
        `${path}/abort`,
        JSON.stringify({
          conversationId: chatId,
          streamId,
          generationCreatedAt,
        }),
      ),
  });
  return {
    ...transport,
    listConversations(cursor, signal) {
      const query = new URLSearchParams({ isArchived: 'false' });
      if (cursor) query.set('cursor', cursor);
      return request(`${base}/api/convos?${query}`, undefined, signal);
    },
    listAgents(cursor, signal) {
      const query = new URLSearchParams({ requiredPermission: String(PermissionBits.VIEW) });
      if (cursor) query.set('cursor', cursor);
      return request(`${base}/api/agents?${query}`, undefined, signal);
    },
    listModels(endpoint, signal) {
      const query = endpoint == null ? '' : `?${new URLSearchParams({ endpoint })}`;
      return request(`${base}/api/models${query}`, undefined, signal);
    },
    loadMessages(conversationId, signal) {
      return request(
        `${base}/api/messages/${encodeURIComponent(conversationId)}`,
        undefined,
        signal,
      );
    },
  };
}
