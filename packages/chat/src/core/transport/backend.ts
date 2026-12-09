import type { ChatAbortResult, ChatStreamStatus, ChatTransport } from '../types';
import { createGenerationTransport } from './generation';
import { generationProtocolHeaders } from '../protocol';
import { createSSETransport } from './sse';

export type ChatBackendOptions = {
  /** The LibreChat server origin and optional deployment path, without `/api`. */
  baseUrl: string;
  /** Read before every request, including each stream attachment. */
  headers: () => Record<string, string>;
};

export function createChatBackend({ baseUrl, headers }: ChatBackendOptions): ChatTransport {
  const base = baseUrl.replace(/\/+$/, '');
  const path = `${base}/api/agents/chat`;
  async function request<T>(url: string, payload?: object, signal?: AbortSignal): Promise<T> {
    const response = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...headers(),
        ...generationProtocolHeaders(),
        ...(payload && { 'Content-Type': 'application/json' }),
      },
      body: payload && JSON.stringify(payload),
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
  return createGenerationTransport({
    baseUrl: base,
    wire: () => createSSETransport({ headers }),
    start: ({ payload }, options) =>
      request(`${path}/${encodeURIComponent(payload.endpoint ?? '')}`, payload, options?.signal),
    getStatus: (id) => request<ChatStreamStatus>(`${path}/status/${encodeURIComponent(id)}`),
    abort: ({ chatId, streamId, generationCreatedAt }) =>
      request<ChatAbortResult>(`${path}/abort`, {
        conversationId: chatId,
        streamId,
        generationCreatedAt,
      }),
  });
}
