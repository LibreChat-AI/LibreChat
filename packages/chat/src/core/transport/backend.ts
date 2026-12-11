import { v4 } from 'uuid';
import {
  PermissionBits,
  codeOutputDownload,
  chatResume,
  fileDownload,
  filePreview,
  messageToolCallPart,
  TOOL_CALL_PREVIEWS_PARAM,
  TOOL_CALL_PREVIEWS_VERSION,
} from 'librechat-data-provider';
import type {
  AgentListResponse,
  ConversationListResponse,
  TMessage,
  TPayload,
  TModelsConfig,
  TStartupConfig,
  TFilePreview,
  ToolCallPartParams,
  ToolCallPartResponse,
} from 'librechat-data-provider';
import type { ChatAbortResult, ChatStreamStatus, ChatTransport } from '../types';
import { createGenerationTransport } from './generation';
import { generationProtocolHeaders } from '../protocol';
import { isLocalImagePath } from '../media';
import { createSSETransport } from './sse';

export function isPrivateImagePath(path: string): boolean {
  const match = /^\/api\/files\/azure-private\/(file|user|agent)\/([^/?#\\]+)(\/avatar)?$/.exec(
    path,
  );
  if (!match || (match[1] === 'file') === Boolean(match[3])) return false;
  try {
    const id = decodeURIComponent(match[2]);
    return id !== '.' && id !== '..' && !/[\/\\\r\n\t\0]/.test(id);
  } catch {
    return false;
  }
}

export type ChatBackendOptions = {
  /** The LibreChat server origin and optional deployment path, without `/api`. */
  baseUrl: string;
  /** Read before every request, including each stream attachment. */
  headers: () => Record<string, string>;
  /** Adds JSON fields to a send. Chat-owned fields take precedence. */
  extendPayload?: (payload: Readonly<TPayload>) => Record<string, unknown>;
};

export type ChatBackend = ChatTransport & {
  listConversations(cursor?: string, signal?: AbortSignal): Promise<ConversationListResponse>;
  listAgents(cursor?: string, signal?: AbortSignal): Promise<AgentListResponse>;
  getStartupConfig(signal?: AbortSignal): Promise<Pick<TStartupConfig, 'interface'>>;
  getFilePreview?(fileId: string, signal?: AbortSignal): Promise<TFilePreview>;
  listModels(endpoint?: string, signal?: AbortSignal): Promise<TModelsConfig>;
  downloadImage?(target: string, signal?: AbortSignal): Promise<Blob>;
  downloadCodeOutput?(target: string, signal?: AbortSignal): Promise<Blob>;
  downloadFile?(owner: string, fileId: string, signal?: AbortSignal): Promise<Blob>;
  loadMessages(
    conversationId: string,
    signal?: AbortSignal,
    options?: { toolPreviews?: boolean },
  ): Promise<TMessage[]>;
  getToolCallPart?(params: ToolCallPartParams, signal?: AbortSignal): Promise<ToolCallPartResponse>;
};

export function createChatBackend({
  baseUrl,
  headers,
  extendPayload,
}: ChatBackendOptions): ChatBackend {
  const base = baseUrl.replace(/\/+$/, '');
  const path = `${base}/api/agents/chat`;
  async function request<T>(url: string, payload?: object, signal?: AbortSignal): Promise<T> {
    const normalize = (error: unknown): never => {
      if (signal?.aborted || !(error instanceof TypeError)) throw error;
      throw Object.assign(new Error('Chat network request failed'), {
        cause: error,
        code: 'ERR_NETWORK',
      });
    };
    const fields = new Headers(headers());
    for (const [name, value] of Object.entries(generationProtocolHeaders())) {
      fields.set(name, value);
    }
    if (payload) fields.set('Content-Type', 'application/json');
    const response = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      headers: fields,
      body: payload && JSON.stringify(payload),
      signal,
    }).catch(normalize);
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => undefined);
      throw Object.assign(new Error(`Chat request failed (${response.status})`), {
        response: { status: response.status, data, headers: Object.fromEntries(response.headers) },
      });
    }
    return response.json().catch(normalize);
  }
  async function download(url: string, signal?: AbortSignal): Promise<Blob> {
    const fields = new Headers(headers());
    fields.set('Accept', 'application/octet-stream');
    const response = await fetch(url, {
      headers: fields,
      signal,
      redirect: 'error',
    });
    if (!response.ok) throw new Error('File download failed');
    return response.blob();
  }
  const transport = createGenerationTransport({
    baseUrl: base,
    wire: () => createSSETransport({ headers }),
    start: ({ payload }, options) =>
      request(`${path}/${encodeURIComponent(payload.endpoint ?? '')}`, payload, options?.signal),
    getStatus: (id, signal) =>
      request<ChatStreamStatus>(`${path}/status/${encodeURIComponent(id)}`, undefined, signal),
    abort: ({ chatId, streamId, generationCreatedAt }) =>
      request<ChatAbortResult>(`${path}/abort`, {
        conversationId: chatId,
        streamId,
        generationCreatedAt,
      }),
  });
  return {
    ...transport,
    resume: (payload) => request(chatResume(base), payload),
    sendMessages(request) {
      const { payload } = request;
      const keyed = payload.clientRequestId ? payload : { ...payload, clientRequestId: v4() };
      const extended = extendPayload?.({ ...keyed });
      return transport.sendMessages({ ...request, payload: { ...extended, ...keyed } });
    },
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
    getStartupConfig(signal) {
      return request(`${base}/api/config`, undefined, signal);
    },
    getFilePreview(id, signal) {
      return request(filePreview(id, base), undefined, signal);
    },
    listModels(endpoint, signal) {
      const query = endpoint == null ? '' : `?${new URLSearchParams({ endpoint })}`;
      return request(`${base}/api/models${query}`, undefined, signal);
    },
    async downloadFile(owner, id, signal) {
      return download(fileDownload(owner, id, base), signal);
    },
    async downloadCodeOutput(target, signal) {
      const url = codeOutputDownload(target, base);
      if (!url) throw new Error('Invalid code output download path');
      return download(url, signal);
    },
    async downloadImage(target, signal) {
      const url =
        isLocalImagePath(target) || isPrivateImagePath(target)
          ? `${base}${target}`
          : codeOutputDownload(target, base);
      if (!url) throw new Error('Invalid image download path');
      return download(url, signal);
    },
    getToolCallPart(params, signal) {
      return request(messageToolCallPart(params, base), undefined, signal);
    },
    loadMessages(conversationId, signal, options) {
      const query = options?.toolPreviews
        ? `?${TOOL_CALL_PREVIEWS_PARAM}=${TOOL_CALL_PREVIEWS_VERSION}`
        : '';
      return request(
        `${base}/api/messages/${encodeURIComponent(conversationId)}${query}`,
        undefined,
        signal,
      );
    },
  };
}
