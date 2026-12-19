import { isIP } from 'node:net';
import { isSlackReplyURL } from 'librechat-data-provider';
import { setTimeout as delay } from 'node:timers/promises';
import { WebClient, LogLevel, WebAPIPlatformError, WebAPIRateLimitedError } from '@slack/web-api';
import type { SlackSuggestedPrompt } from 'librechat-data-provider';
import type { Block, KnownBlock, View } from '@slack/types';
import type { WebAPICallResult } from '@slack/web-api';
import type { GatewayConfig } from './config';
import type { Logger } from './types';

export type SlackBlocks = (Block | KnownBlock)[];
export type SlackView = View;
export type SlackStreamChunk =
  | { type: 'markdown_text'; text: string }
  | {
      type: 'task_update';
      id: string;
      title: string;
      status: 'pending' | 'in_progress' | 'complete' | 'error';
      details?: string;
    }
  | { type: 'plan_update'; title: string };
export type SlackWriteOutcome = 'permanent' | 'retryable' | 'unknown';
type SlackPresentationRejection = 'invalid_blocks' | 'invalid_attachments' | 'msg_blocks_too_long';
export interface SlackMessage {
  channel: string;
  text: string;
  thread_ts?: string;
  blocks?: SlackBlocks;
}
export interface SlackMessageReceipt {
  channel: string;
  ts: string;
}
export interface SlackThreadReply {
  ts: string;
  user?: string;
  bot_id?: string;
  text: string;
}
export interface SlackThreadRepliesPage {
  messages: SlackThreadReply[];
  hasMore: boolean;
  nextCursor?: string;
}
interface SlackResult extends WebAPICallResult {
  channel?: unknown;
  ts?: unknown;
  warning?: unknown;
  warnings?: unknown;
  file_id?: unknown;
  upload_url?: unknown;
  files?: unknown;
}

export class SlackWriteError extends Error {
  constructor(
    readonly outcome: SlackWriteOutcome,
    readonly retryAfterMs = 0,
    readonly code: SlackPresentationRejection | '' = '',
    /** Slack's own error code when it answered with one (bounded to known codes), else ''. */
    readonly platform = '',
  ) {
    super(`Slack write ${outcome}`);
    this.name = 'SlackWriteError';
  }
}

const updates = new Set([
  'chat.update',
  'chat.delete',
  'reactions.add',
  'reactions.remove',
  'agents.sessions.setStatus',
  'assistant.threads.setSuggestedPrompts',
  'assistant.threads.setTitle',
  'views.publish',
]);
const methods = new Set([
  ...updates,
  'chat.postMessage',
  'chat.postEphemeral',
  'conversations.open',
  'conversations.replies',
  'views.open',
  'views.update',
  'files.getUploadURLExternal',
  'files.completeUploadExternal',
  'chat.startStream',
  'chat.appendStream',
  'chat.stopStream',
]);
const diagnosticCodes = new Set([
  'invalid_arguments',
  'invalid_arg_name',
  'invalid_post_type',
  'invalid_json',
  'invalid_blocks',
  'invalid_attachments',
  'msg_blocks_too_long',
  'missing_scope',
  'not_allowed',
  'channel_not_found',
  'not_in_channel',
  'thread_not_found',
  'invalid_thread_ts',
  'invalid_status',
  'invalid_auth',
  'not_authed',
  'unknown_method',
  'method_not_supported_for_channel_type',
  'internal_error',
  'fatal_error',
  'ratelimited',
  'service_unavailable',
  'message_not_in_streaming_state',
  'message_not_owned_by_app',
  'streaming_state_conflict',
  'stopped_by_user',
  'msg_too_long',
  'not_allowed_token_type',
  'restricted_action',
  'feature_not_enabled',
  'paid_only',
  'team_access_not_granted',
]);
/** Only explicit method/authorization rejections prove that Slack did not execute a write. */
const permanentRejections = new Set([
  'cant_delete_message',
  'invalid_arguments',
  'invalid_arg_name',
  'invalid_post_type',
  'invalid_json',
  'missing_scope',
  'not_allowed',
  'channel_not_found',
  'not_in_channel',
  'thread_not_found',
  'invalid_thread_ts',
  'invalid_status',
  'invalid_auth',
  'not_authed',
  'token_expired',
  'token_revoked',
  'account_inactive',
  'no_permission',
  'not_in_channel',
  'is_archived',
  'user_not_found',
  'unknown_method',
  'method_not_supported_for_channel_type',
]);
const permanentHttpRejections = new Set([400, 401, 403, 404, 405, 406, 410, 413, 414, 415, 422]);
const mutedLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  setLevel() {},
  setName() {},
  getLevel: () => LogLevel.ERROR,
};

/** Signed upload capabilities stay in memory; only Slack or exact loopback fixtures may receive bytes. */
export function validSlackUploadURL(raw: string, apiBase: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hash) return false;
    if (url.protocol === 'https:' && url.host === 'files.slack.com') return true;
    const base = new URL(apiBase);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const loopback = isIP(host) && (host === '::1' || host.startsWith('127.'));
    return Boolean(
      loopback && url.protocol === 'http:' && base.protocol === 'http:' && url.host === base.host,
    );
  } catch {
    return false;
  }
}

export class SlackClient {
  constructor(
    private readonly config: Pick<GatewayConfig, 'SLACK_API_BASE_URL' | 'API_CALL_TIMEOUT_MS'>,
    private readonly logger?: Logger,
    private readonly transport: typeof fetch = fetch,
  ) {}

  async replacePrivateReply(
    url: string,
    message: Pick<SlackMessage, 'text' | 'blocks'>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!isSlackReplyURL(url)) throw new TypeError('Invalid Slack reply URL');
    const result = await this.transport(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([
        AbortSignal.timeout(this.config.API_CALL_TIMEOUT_MS),
        ...(signal ? [signal] : []),
      ]),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...message, replace_original: true }),
    });
    await result.body?.cancel();
    if (!result.ok) throw new Error('Slack link update unavailable');
  }

  private async call(
    token: string,
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    once = false,
  ): Promise<SlackResult> {
    const boundedSignal = AbortSignal.any([
      AbortSignal.timeout(this.config.API_CALL_TIMEOUT_MS),
      ...(signal ? [signal] : []),
    ]);
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let retryAfterMs = 0;
      let validEnvelope = false;
      const client = new WebClient(token, {
        slackApiUrl: this.config.SLACK_API_BASE_URL.replace(/\/?$/, '/'),
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        allowAbsoluteUrls: false,
        logger: mutedLogger,
        fetch: async (url, init) => {
          const response = await this.transport(url, {
            ...init,
            signal: boundedSignal,
            redirect: 'error',
          });
          status = response.status;
          const seconds = Number(response.headers.get('retry-after'));
          retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          try {
            while (reader) {
              const chunk = await reader.read();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > 1024 * 1024) throw new Error('Slack response too large');
              chunks.push(chunk.value);
            }
          } finally {
            await reader?.cancel();
            reader?.releaseLock();
          }
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const envelope: { ok?: unknown; error?: unknown } = JSON.parse(text);
            validEnvelope = Boolean(
              envelope &&
                (envelope.ok === true ||
                  (envelope.ok === false && typeof envelope.error === 'string')),
            );
          } catch {
            /* The SDK maps malformed bodies to a platform error; that is not a rejection. */
          }
          return new Response(text, { status: response.status, headers: response.headers });
        },
      });
      try {
        boundedSignal.throwIfAborted();
        return await client.apiCall(method, payload);
      } catch (error) {
        if (
          error instanceof WebAPIPlatformError &&
          validEnvelope &&
          ((method === 'chat.delete' && error.data.error === 'message_not_found') ||
            (method === 'reactions.add' && error.data.error === 'already_reacted') ||
            (method === 'reactions.remove' && error.data.error === 'no_reaction'))
        )
          return { ok: true };
        const platformCode =
          validEnvelope && error instanceof WebAPIPlatformError ? error.data.error : undefined;
        const code =
          platformCode === 'invalid_blocks' ||
          platformCode === 'invalid_attachments' ||
          ((method === 'chat.postMessage' || method === 'chat.stopStream') &&
            status === 200 &&
            platformCode === 'msg_blocks_too_long')
            ? platformCode
            : '';
        const uncertain: SlackWriteOutcome = !once && updates.has(method) ? 'retryable' : 'unknown';
        let outcome: SlackWriteOutcome = uncertain;
        if (
          status === 429 ||
          error instanceof WebAPIRateLimitedError ||
          platformCode === 'ratelimited'
        ) {
          outcome = 'retryable';
          if (error instanceof WebAPIRateLimitedError) retryAfterMs = error.retryAfter * 1000;
        } else if (platformCode != null) {
          outcome = code || permanentRejections.has(platformCode) ? 'permanent' : uncertain;
        } else if (permanentHttpRejections.has(status)) {
          outcome = 'permanent';
        }
        let platform = '';
        if (platformCode != null)
          platform = diagnosticCodes.has(platformCode) ? platformCode : 'platform_error';
        const failure = new SlackWriteError(outcome, retryAfterMs, code, platform);
        const operation = methods.has(method) ? method : 'unknown';
        let reason = status ? 'http_error' : 'transport_error';
        if (boundedSignal.aborted) reason = 'cancelled';
        if (platform) reason = platform;
        this.logger?.warn(`slack_api_call_failed:${operation}:${status}:${reason}`);
        const wait = retryAfterMs || 200 * 2 ** attempt;
        if (
          once ||
          !updates.has(method) ||
          outcome !== 'retryable' ||
          attempt >= 2 ||
          wait > 5000 ||
          boundedSignal.aborted
        )
          throw failure;
        try {
          await delay(wait, undefined, { signal: boundedSignal });
        } catch {
          throw failure;
        }
      }
    }
  }

  async postMessage(
    token: string,
    message: SlackMessage,
    signal?: AbortSignal,
  ): Promise<SlackMessageReceipt> {
    const result = await this.call(
      token,
      'chat.postMessage',
      {
        ...message,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      },
      signal,
    );
    return this.messageReceipt(result, message.channel);
  }

  /** A rejected rich payload created nothing; only that explicit rejection permits a text fallback. */
  async deliverPart(
    token: string,
    message: SlackMessage,
    signal?: AbortSignal,
  ): Promise<SlackMessageReceipt> {
    try {
      return await this.postMessage(token, message, signal);
    } catch (error) {
      if (
        !message.blocks?.length ||
        !(error instanceof SlackWriteError) ||
        error.outcome !== 'permanent' ||
        !error.code
      )
        throw error;
      return this.postMessage(token, { ...message, blocks: [] }, signal);
    }
  }

  /** Deleting the same bot-owned message is idempotent, including an already absent message. */
  async deleteMessage(
    token: string,
    message: SlackMessageReceipt,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(token, 'chat.delete', { ...message }, signal);
  }

  async updateMessage(
    token: string,
    message: SlackMessage & { ts: string },
    signal?: AbortSignal,
  ): Promise<SlackMessageReceipt> {
    const result = await this.call(token, 'chat.update', { ...message, parse: 'none' }, signal);
    const receipt = this.messageReceipt(result, message.channel);
    if (receipt.ts !== message.ts) throw new SlackWriteError('unknown');
    return receipt;
  }

  /** Durable progress has its own persisted attempt; even an update must not hide another write. */
  async updateMessageOnce(
    token: string,
    message: SlackMessage & { ts: string },
    signal?: AbortSignal,
  ): Promise<SlackMessageReceipt> {
    const result = await this.call(
      token,
      'chat.update',
      { ...message, parse: 'none' },
      signal,
      true,
    );
    const receipt = this.messageReceipt(result, message.channel);
    if (receipt.ts !== message.ts) throw new SlackWriteError('unknown');
    return receipt;
  }

  private messageReceipt(result: SlackResult, channel: string): SlackMessageReceipt {
    if (
      result.channel !== channel ||
      typeof result.ts !== 'string' ||
      !/^\d+\.\d+$/.test(result.ts)
    )
      throw new SlackWriteError('unknown');
    return { channel, ts: result.ts };
  }

  /** Starts a streamed reply in a thread. Never repeated: a second call would start a second one. */
  async startStream(
    token: string,
    stream: {
      channel: string;
      threadTs: string;
      teamId: string;
      userId: string;
      text?: string;
      chunks?: SlackStreamChunk[];
      taskDisplayMode?: 'timeline' | 'plan';
    },
    signal?: AbortSignal,
  ): Promise<SlackMessageReceipt> {
    const payload: Record<string, unknown> = {
      channel: stream.channel,
      thread_ts: stream.threadTs,
      recipient_team_id: stream.teamId,
      recipient_user_id: stream.userId,
    };
    if (stream.chunks?.length) {
      payload.chunks = stream.chunks;
      if (stream.taskDisplayMode) payload.task_display_mode = stream.taskDisplayMode;
    } else {
      payload.markdown_text = stream.text ?? '';
      if (stream.taskDisplayMode === 'plan') payload.task_display_mode = stream.taskDisplayMode;
    }
    const result = await this.call(token, 'chat.startStream', payload, signal, true);
    return this.messageReceipt(result, stream.channel);
  }

  /** Adds text or task chunks to a streamed reply. Never repeated: Slack would duplicate entries. */
  async appendStream(
    token: string,
    stream: SlackMessageReceipt & { text?: string; chunks?: SlackStreamChunk[] },
    signal?: AbortSignal,
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      channel: stream.channel,
      ts: stream.ts,
    };
    if (stream.chunks?.length) payload.chunks = stream.chunks;
    else payload.markdown_text = stream.text ?? '';
    await this.call(token, 'chat.appendStream', payload, signal, true);
  }

  /** Ends a streamed reply where it is; one that has already ended counts as ended. */
  async stopStream(
    token: string,
    stream: SlackMessageReceipt & {
      /** What Slack sets the session to; it uses `active` when this is left out. */
      sessionStatus?: 'processing' | 'suspended' | 'active' | 'closed';
    },
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.call(
        token,
        'chat.stopStream',
        {
          channel: stream.channel,
          ts: stream.ts,
          ...(stream.sessionStatus ? { session_status: stream.sessionStatus } : {}),
        },
        signal,
        true,
      );
    } catch (error) {
      if (error instanceof SlackWriteError && error.platform === 'message_not_in_streaming_state')
        return;
      throw error;
    }
  }

  /**
   * Finalizes a live streamed reply in place with any remaining markdown tail and trailing
   * blocks. Unlike best-effort `stopStream`, `message_not_in_streaming_state` throws so the
   * caller knows the tail and blocks were not applied and can fall back to `chat.postMessage`.
   */
  async finalizeStream(
    token: string,
    stream: SlackMessageReceipt & {
      text?: string;
      chunks?: SlackStreamChunk[];
      blocks?: SlackBlocks;
      sessionStatus?: 'processing' | 'suspended' | 'active' | 'closed';
    },
    signal?: AbortSignal,
  ): Promise<SlackMessageReceipt> {
    const payload: Record<string, unknown> = {
      channel: stream.channel,
      ts: stream.ts,
      ...(stream.blocks?.length ? { blocks: stream.blocks } : {}),
      ...(stream.sessionStatus ? { session_status: stream.sessionStatus } : {}),
    };
    if (stream.chunks?.length) payload.chunks = stream.chunks;
    else if (stream.text) payload.markdown_text = stream.text;
    const result = await this.call(token, 'chat.stopStream', payload, signal, true);
    if (
      (result.channel !== undefined && result.channel !== stream.channel) ||
      (result.ts !== undefined && result.ts !== stream.ts)
    )
      throw new SlackWriteError('unknown');
    return { channel: stream.channel, ts: stream.ts };
  }

  async ephemeral(
    token: string,
    message: SlackMessage & { user: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(
      token,
      'chat.postEphemeral',
      {
        ...message,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      },
      signal,
    );
  }

  async openConversation(token: string, user: string, signal?: AbortSignal): Promise<string> {
    const result = await this.call(token, 'conversations.open', { users: user }, signal);
    if (
      !result.channel ||
      typeof result.channel !== 'object' ||
      !('id' in result.channel) ||
      typeof result.channel.id !== 'string' ||
      !result.channel.id
    )
      throw new SlackWriteError('unknown');
    return result.channel.id;
  }

  async listThreadReplies(
    token: string,
    input: { channel: string; ts: string; limit?: number; cursor?: string; latest?: string },
    signal?: AbortSignal,
  ): Promise<SlackThreadRepliesPage> {
    const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 30)), 100);
    const result = await this.call(
      token,
      'conversations.replies',
      {
        channel: input.channel,
        ts: input.ts,
        limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.latest ? { latest: input.latest, inclusive: true } : {}),
      },
      signal,
    );
    const raw = (result as { messages?: unknown }).messages;
    const messages: SlackThreadReply[] = [];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const msg = item as Record<string, unknown>;
        if (typeof msg.ts !== 'string' || !msg.ts) continue;
        messages.push({
          ts: msg.ts,
          ...(typeof msg.user === 'string' && msg.user ? { user: msg.user } : {}),
          ...(typeof msg.bot_id === 'string' && msg.bot_id ? { bot_id: msg.bot_id } : {}),
          text: typeof msg.text === 'string' ? msg.text : '',
        });
      }
    }
    const meta = (result as { response_metadata?: unknown }).response_metadata;
    const nextCursor =
      meta &&
      typeof meta === 'object' &&
      typeof (meta as { next_cursor?: unknown }).next_cursor === 'string' &&
      (meta as { next_cursor: string }).next_cursor.trim()
        ? (meta as { next_cursor: string }).next_cursor.trim()
        : undefined;
    const hasMore = (result as { has_more?: unknown }).has_more === true || Boolean(nextCursor);
    return { messages, hasMore, ...(nextCursor ? { nextCursor } : {}) };
  }

  async openView(
    token: string,
    triggerId: string,
    view: SlackView,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(token, 'views.open', { trigger_id: triggerId, view }, signal);
  }

  async updateView(
    token: string,
    viewId: string,
    view: SlackView,
    hash?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(
      token,
      'views.update',
      { view_id: viewId, view, ...(hash ? { hash } : {}) },
      signal,
    );
  }

  async publishHome(
    token: string,
    userId: string,
    view: SlackView,
    hash?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(
      token,
      'views.publish',
      { user_id: userId, view, ...(hash ? { hash } : {}) },
      signal,
    );
  }

  async reaction(
    token: string,
    action: 'add' | 'remove',
    channel: string,
    ts: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(token, `reactions.${action}`, { channel, timestamp: ts, name }, signal);
  }

  async setSessionStatus(
    token: string,
    session: {
      channel: string;
      threadTs: string;
      status: 'processing' | 'suspended' | 'active' | 'closed';
      title?: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await this.call(
      token,
      'agents.sessions.setStatus',
      {
        channel_id: session.channel,
        thread_ts: session.threadTs,
        status: session.status,
        ...(session.title?.trim()
          ? { title: [...session.title.trim()].slice(0, 200).join('') }
          : {}),
      },
      signal,
    );
    if (
      result.warning === 'missing_agent_session_stopped_event_subscription' ||
      (Array.isArray(result.warnings) &&
        result.warnings.includes('missing_agent_session_stopped_event_subscription'))
    ) {
      this.logger?.warn('slack_native_status_missing_stop_subscription');
      throw new SlackWriteError('permanent');
    }
  }

  async setSuggestedPrompts(
    token: string,
    input: {
      channelId: string;
      threadTs?: string;
      title?: string;
      prompts: readonly SlackSuggestedPrompt[];
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const prompts = input.prompts.slice(0, 4).map(({ title, message }) => ({ title, message }));
    if (!prompts.length) return;
    await this.call(
      token,
      'assistant.threads.setSuggestedPrompts',
      {
        channel_id: input.channelId,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
        ...(input.title?.trim() ? { title: [...input.title.trim()].slice(0, 200).join('') } : {}),
        prompts,
      },
      signal,
    );
  }

  async setThreadTitle(
    token: string,
    input: { channelId: string; threadTs: string; title: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const title = [...input.title.trim()].slice(0, 200).join('');
    if (!title) return;
    await this.call(
      token,
      'assistant.threads.setTitle',
      {
        channel_id: input.channelId,
        thread_ts: input.threadTs,
        title,
      },
      signal,
    );
  }

  async allocateArtifact(
    token: string,
    filename: string,
    bytes: number,
    signal?: AbortSignal,
  ): Promise<{ fileId: string; uploadUrl: string }> {
    const result = await this.call(
      token,
      'files.getUploadURLExternal',
      { filename, length: bytes },
      signal,
    );
    if (
      typeof result.file_id !== 'string' ||
      !result.file_id ||
      result.file_id.length > 128 ||
      typeof result.upload_url !== 'string'
    )
      throw new SlackWriteError('unknown');
    // Checkpoint the known ID before validating its upload capability.
    return { fileId: result.file_id, uploadUrl: result.upload_url };
  }

  async uploadArtifact(url: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (!validSlackUploadURL(url, this.config.SLACK_API_BASE_URL))
      throw new SlackWriteError('permanent');
    try {
      const response = await this.transport(url, {
        method: 'POST',
        body: Buffer.from(data),
        headers: { 'Content-Type': 'application/octet-stream' },
        redirect: 'error',
        signal: AbortSignal.any([
          AbortSignal.timeout(this.config.API_CALL_TIMEOUT_MS),
          ...(signal ? [signal] : []),
        ]),
      });
      await response.body?.cancel();
      if (response.status !== 200) throw new SlackWriteError('unknown');
    } catch {
      throw new SlackWriteError('unknown');
    }
  }

  async completeArtifact(
    token: string,
    file: { channel: string; threadTs: string; fileId: string; filename: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await this.call(
      token,
      'files.completeUploadExternal',
      {
        files: [{ id: file.fileId, title: file.filename }],
        channel_id: file.channel,
        thread_ts: file.threadTs,
      },
      signal,
    );
    if (
      !Array.isArray(result.files) ||
      result.files.length !== 1 ||
      !result.files[0] ||
      typeof result.files[0] !== 'object' ||
      !('id' in result.files[0]) ||
      result.files[0].id !== file.fileId
    )
      throw new SlackWriteError('unknown');
  }
}
