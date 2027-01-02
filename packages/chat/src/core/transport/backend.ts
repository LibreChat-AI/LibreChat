import { v4 } from 'uuid';
import {
  Constants,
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
  Agent,
  AgentListResponse,
  ConversationListResponse,
  TMessage,
  TPayload,
  TModelsConfig,
  TStartupConfig,
  TFilePreview,
  ToolCallPartParams,
  ToolCallPartResponse,
  TConversationDetail,
  TForkConvoRequest,
  TForkConvoResponse,
  TUpdateFeedbackRequest,
  TUpdateFeedbackResponse,
} from 'librechat-data-provider';
import type { ChatAbortResult, ChatStreamStatus, ChatTransport } from '../types';
import type { ChatHeaders } from './headers';
import { createGenerationTransport } from './generation';
import { generationProtocolHeaders } from '../protocol';
import { sendWhenReady } from '../resumable/start';
import { isLocalImagePath } from '../media';
import { createSSETransport } from './sse';
import { readHeaders } from './headers';

export type ChatBackendOptions = {
  /** The LibreChat server origin and optional deployment path, without `/api`. */
  baseUrl: string;
  /**
   * Called before every request and every stream attachment, and never cached. May return a
   * promise, so a host can fetch a fresh short-lived token for each request; a callback that
   * throws or rejects fails that request with the code `ERR_HEADERS`.
   */
  headers: ChatHeaders;
  /** Adds JSON fields to a send. Chat-owned fields take precedence. */
  extendPayload?: (payload: Readonly<TPayload>) => Record<string, unknown>;
};

export type ChatBackend = ChatTransport & {
  listConversations(cursor?: string, signal?: AbortSignal): Promise<ConversationListResponse>;
  /** One stored conversation: its title, and the target its next turn runs against. */
  getConversation?(conversationId: string, signal?: AbortSignal): Promise<TConversationDetail>;
  listAgents(cursor?: string, signal?: AbortSignal): Promise<AgentListResponse>;
  /** One agent the reader can use; rejects with a 403 or 404 response when they cannot. */
  getAgent?(agentId: string, signal?: AbortSignal): Promise<Agent>;
  getStartupConfig(
    signal?: AbortSignal,
  ): Promise<Pick<TStartupConfig, 'interface'> & Partial<Pick<TStartupConfig, 'modelSpecs'>>>;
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
  /** Reads one stored message; `null` when the conversation has none by that id. */
  loadMessage?(target: StoredMessage, signal?: AbortSignal): Promise<TMessage | null>;
  getToolCallPart?(params: ToolCallPartParams, signal?: AbortSignal): Promise<ToolCallPartResponse>;
  /** Saves new text for a stored message, as LibreChat's editor's Save does. */
  updateMessage?(message: MessageTextUpdate, signal?: AbortSignal): Promise<void>;
  /** Rates a reply, or clears its rating when `feedback` is absent. */
  updateFeedback?(
    target: StoredMessage,
    request: TUpdateFeedbackRequest,
    signal?: AbortSignal,
  ): Promise<TUpdateFeedbackResponse>;
  /** Copies a chat, up to or from one of its messages, into a new one. */
  forkConversation?(
    request: TForkConvoRequest,
    signal?: AbortSignal,
  ): Promise<Pick<TForkConvoResponse, 'conversation'>>;
};

/** A message the server stores, by conversation and id. */
export type StoredMessage = { conversationId: string; messageId: string };

/** A stored message and the text it is saved with. */
export type MessageTextUpdate = StoredMessage & { text: string };

export function createChatBackend({
  baseUrl,
  headers,
  extendPayload,
}: ChatBackendOptions): ChatBackend {
  const base = baseUrl.replace(/\/+$/, '');
  const path = `${base}/api/agents/chat`;
  async function request<T>(
    url: string,
    payload?: object,
    signal?: AbortSignal,
    method: 'POST' | 'PUT' = 'POST',
  ): Promise<T> {
    const normalize = (error: unknown): never => {
      if (signal?.aborted || !(error instanceof TypeError)) throw error;
      throw Object.assign(new Error('Chat network request failed'), {
        cause: error,
        code: 'ERR_NETWORK',
      });
    };
    const fields = new Headers(await readHeaders(headers, signal));
    for (const [name, value] of Object.entries(generationProtocolHeaders())) {
      fields.set(name, value);
    }
    if (payload) fields.set('Content-Type', 'application/json');
    const response = await fetch(url, {
      method: payload ? method : 'GET',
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
    // Some admission failures arrive as a single SSE error with HTTP 200.
    if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
      const data = await response.text().catch(normalize);
      throw Object.assign(new Error('Unexpected event stream'), {
        response: { status: response.status, data },
      });
    }
    return response.json().catch(normalize);
  }
  async function download(url: string, signal?: AbortSignal): Promise<Blob> {
    const fields = new Headers(await readHeaders(headers, signal));
    fields.set('Accept', 'application/octet-stream');
    const response = await fetch(url, {
      headers: fields,
      signal,
      redirect: 'error',
    });
    if (!response.ok) throw new Error('File download failed');
    return response.blob();
  }
  const messageUrl = (conversationId: string, messageId: string): string =>
    `${base}/api/messages/${encodeURIComponent(conversationId)}/${encodeURIComponent(messageId)}`;
  const transport = createGenerationTransport({
    baseUrl: base,
    wire: () => createSSETransport({ headers }),
    start: ({ payload }, options) =>
      request(`${path}/${encodeURIComponent(payload.endpoint ?? '')}`, payload, options?.signal),
    getStatus: (id, signal) =>
      request<ChatStreamStatus>(`${path}/status/${encodeURIComponent(id)}`, undefined, signal),
    abort: ({ chatId, streamId, generationCreatedAt, clientRequestId }, options) =>
      request<ChatAbortResult>(
        `${path}/abort`,
        chatId === Constants.NEW_CONVO && streamId == null && clientRequestId != null
          ? { clientRequestId }
          : {
              conversationId: chatId,
              streamId,
              generationCreatedAt,
            },
        options?.signal,
      ),
  });
  return {
    ...transport,
    resume: (payload) => sendWhenReady(() => request(chatResume(base), payload)),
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
    getConversation(conversationId, signal) {
      return request(`${base}/api/convos/${encodeURIComponent(conversationId)}`, undefined, signal);
    },
    listAgents(cursor, signal) {
      const query = new URLSearchParams({ requiredPermission: String(PermissionBits.VIEW) });
      if (cursor) query.set('cursor', cursor);
      return request(`${base}/api/agents?${query}`, undefined, signal);
    },
    getAgent(agentId, signal) {
      return request(`${base}/api/agents/${encodeURIComponent(agentId)}`, undefined, signal);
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
      const url = isLocalImagePath(target) ? `${base}${target}` : codeOutputDownload(target, base);
      if (!url) throw new Error('Invalid image download path');
      return download(url, signal);
    },
    async updateMessage({ conversationId, messageId, text }, signal) {
      await request(messageUrl(conversationId, messageId), { text }, signal, 'PUT');
    },
    updateFeedback({ conversationId, messageId }, body, signal) {
      return request(`${messageUrl(conversationId, messageId)}/feedback`, body, signal, 'PUT');
    },
    forkConversation(body, signal) {
      const query = `${TOOL_CALL_PREVIEWS_PARAM}=${TOOL_CALL_PREVIEWS_VERSION}`;
      return request(`${base}/api/convos/fork?${query}`, body, signal);
    },
    getToolCallPart(params, signal) {
      return request(messageToolCallPart(params, base), undefined, signal);
    },
    async loadMessage({ conversationId, messageId }, signal) {
      const found = await request<TMessage[]>(
        messageUrl(conversationId, messageId),
        undefined,
        signal,
      );
      return found.find((message) => message.messageId === messageId) ?? null;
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

/**
 * `stock` with a host's `replacements` in its place. A replacement of `undefined` switches an
 * optional call off; a required one keeps the stock call.
 */
export function replaceBackend(
  stock: ChatBackend,
  replacements: Partial<ChatBackend> = {},
): ChatBackend {
  return {
    ...stock,
    ...replacements,
    sendMessages: replacements.sendMessages ?? stock.sendMessages,
    reconnectToStream: replacements.reconnectToStream ?? stock.reconnectToStream,
    abort: replacements.abort ?? stock.abort,
    listConversations: replacements.listConversations ?? stock.listConversations,
    listAgents: replacements.listAgents ?? stock.listAgents,
    getStartupConfig: replacements.getStartupConfig ?? stock.getStartupConfig,
    listModels: replacements.listModels ?? stock.listModels,
    loadMessages: replacements.loadMessages ?? stock.loadMessages,
  };
}
