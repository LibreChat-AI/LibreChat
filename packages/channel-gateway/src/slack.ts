import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { isSlackReplyURL } from 'librechat-data-provider';
import { setTimeout as delay } from 'node:timers/promises';
import { WebClient, LogLevel, WebAPIPlatformError, WebAPIRateLimitedError } from '@slack/web-api';
import type { SlackSuggestedPrompt } from 'librechat-data-provider';
import type { Block, KnownBlock, View } from '@slack/types';
import type { WebAPICallResult } from '@slack/web-api';
import type { GatewayConfig } from './config';
import type { Logger } from './types';
import { LastingConditions } from './conditions';
import { boundedBody } from './transport';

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
  /** Bot or webhook display name when Slack provides `bot_profile.name` or `username`. */
  botName?: string;
  /** Sanitized attachment filenames shown in Slack on this thread message (metadata only). */
  fileNames?: string[];
  text: string;
}
export interface SlackThreadRepliesPage {
  messages: SlackThreadReply[];
  hasMore: boolean;
  nextCursor?: string;
}
/** Generic sanitized Slack user profile projection (no email/phone PII). */
export interface SlackUserInfo {
  id: string;
  displayName: string;
  handle?: string;
  isBot?: boolean;
}
export type SlackUserInfoResult =
  | { ok: true; user: SlackUserInfo }
  | { ok: false; reason: 'missing_scope' | 'not_found' | 'unavailable' };
export type SlackFileDownloadResult =
  | { ok: true; bytes: Buffer; contentType: string }
  | { ok: false; reason: 'missing_scope' | 'too_large' | 'download_failed' };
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
  'users.info',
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
  'user_not_found',
  'user_not_in_channel',
  'is_archived',
  'messages_tab_disabled',
  'restricted_action_read_only_channel',
  'restricted_action_thread_only_channel',
  'restricted_action_thread_locked',
  'restricted_action_non_threadable_channel',
  'cannot_reply_to_message',
  'posting_to_channel_denied',
  'app_access_restricted',
  'ekm_access_denied',
  'cannot_dm_bot',
  'user_disabled',
  'user_not_visible',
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
  'user_not_in_channel',
  'messages_tab_disabled',
  'restricted_action',
  'restricted_action_read_only_channel',
  'restricted_action_thread_only_channel',
  'restricted_action_thread_locked',
  'restricted_action_non_threadable_channel',
  'cannot_reply_to_message',
  'posting_to_channel_denied',
  'app_access_restricted',
  'ekm_access_denied',
  'cannot_dm_bot',
  'user_disabled',
  'user_not_visible',
  'msg_too_long',
  'not_allowed_token_type',
  'team_access_not_granted',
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

const SLACK_FILE_DOWNLOAD_HOSTS = new Set(['files.slack.com', 'files-origin.slack.com']);
const SLACK_FILE_DOWNLOAD_TIMEOUT_MS = 15_000;
const SLACK_FILE_DOWNLOAD_MAX_REDIRECTS = 2;
const SLACK_LOGIN_HTML_RE =
  /<title>\s*Sign in\b|slack\.com\/signin|action="\/signin|name="signin"|redir=%2Ffiles/i;

/** Inbound Slack files may only be fetched from Slack's private file hosts or the exact loopback fixture. */
export function validSlackFileDownloadURL(raw: string, apiBase: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hash) return false;
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:' && url.port === '' && SLACK_FILE_DOWNLOAD_HOSTS.has(host)) {
      return true;
    }
    const base = new URL(apiBase);
    const bare = host.replace(/^\[|\]$/g, '');
    const loopback = isIP(bare) && (bare === '::1' || bare.startsWith('127.'));
    return Boolean(
      loopback && url.protocol === 'http:' && base.protocol === 'http:' && url.host === base.host,
    );
  } catch {
    return false;
  }
}

function isSlackLoginRedirect(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return (
      host === 'slack.com' || (host.endsWith('.slack.com') && !SLACK_FILE_DOWNLOAD_HOSTS.has(host))
    );
  } catch {
    return false;
  }
}

function looksLikeSlackLoginHtml(
  contentType: string,
  bytes: Buffer,
  expectedMediaType?: string,
): boolean {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  if (mime !== 'text/html' && mime !== 'application/xhtml+xml') return false;
  if (expectedMediaType?.split(';', 1)[0].trim().toLowerCase() !== 'text/html') return true;
  const sample = bytes.subarray(0, 4096).toString('utf8');
  return SLACK_LOGIN_HTML_RE.test(sample);
}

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

const USER_INFO_CACHE_MAX_ENTRIES = 500;
const USER_INFO_CACHE_TTL_MS = 10 * 60_000;
const USER_INFO_NEGATIVE_TTL_MS = 60_000;
const USER_INFO_MISSING_SCOPE_MAX_TOKENS = 100;
const USER_LABEL_MAX_POINTS = 80;
const THREAD_FILE_NAMES_MAX = 10;
const THREAD_FILENAME_MAX_POINTS = 120;

function sanitizeSlackLabel(raw: unknown, maxPoints = USER_LABEL_MAX_POINTS): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const points = [...cleaned];
  return points.length <= maxPoints ? cleaned : points.slice(0, maxPoints).join('').trimEnd();
}

function sanitizeSlackHandle(raw: unknown): string | undefined {
  const cleaned = sanitizeSlackLabel(raw, USER_LABEL_MAX_POINTS).replace(/^@+/, '').trim();
  return cleaned || undefined;
}

function tokenCachePrefix(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function parseSlackUserInfo(userId: string, raw: unknown): SlackUserInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const user = raw as Record<string, unknown>;
  const profile =
    user.profile && typeof user.profile === 'object'
      ? (user.profile as Record<string, unknown>)
      : undefined;
  const handle = sanitizeSlackHandle(user.name);
  const displayName =
    sanitizeSlackLabel(profile?.display_name_normalized) ||
    sanitizeSlackLabel(profile?.display_name) ||
    sanitizeSlackLabel(profile?.real_name_normalized) ||
    sanitizeSlackLabel(profile?.real_name) ||
    sanitizeSlackLabel(user.real_name) ||
    handle ||
    '';
  if (!displayName) return null;
  return {
    id: userId,
    displayName,
    ...(handle ? { handle } : {}),
    ...(user.is_bot === true ? { isBot: true } : {}),
  };
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export class SlackClient {
  private readonly userCache = new Map<
    string,
    { result: SlackUserInfoResult; expiresAt: number }
  >();
  private readonly userMissingScope = new Map<string, number>();
  private readonly userInFlight = new Map<string, Promise<SlackUserInfoResult>>();
  /** Kept here because this client lasts as long as the gateway does. */
  readonly conditions: LastingConditions;

  constructor(
    private readonly config: Pick<GatewayConfig, 'SLACK_API_BASE_URL' | 'API_CALL_TIMEOUT_MS'>,
    private readonly logger?: Logger,
    private readonly transport: typeof fetch = fetch,
  ) {
    this.conditions = new LastingConditions(logger);
  }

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

  /**
   * Resolves a Slack user's sanitized display name and handle via `users.info` with a bounded
   * per-token-hash TTL/LRU cache and graceful `missing_scope` degradation. Never reads email PII.
   */
  async getUserInfo(
    token: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<SlackUserInfoResult> {
    if (!userId || !/^[^:\s/\\]{1,128}$/.test(userId)) {
      return { ok: false, reason: 'not_found' };
    }
    const now = Date.now();
    const prefix = tokenCachePrefix(token);
    const missingUntil = this.userMissingScope.get(prefix);
    if (missingUntil != null) {
      if (missingUntil > now) return { ok: false, reason: 'missing_scope' };
      this.userMissingScope.delete(prefix);
    }
    const cacheKey = `${prefix}:${userId}`;
    const cached = this.userCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        this.userCache.delete(cacheKey);
        this.userCache.set(cacheKey, cached);
        return cached.result;
      }
      this.userCache.delete(cacheKey);
    }
    const pending = this.userInFlight.get(cacheKey);
    if (pending) {
      return (await raceWithSignal(pending, signal)) ?? { ok: false, reason: 'unavailable' };
    }
    const fetchPromise: Promise<SlackUserInfoResult> = (async () => {
      try {
        const result = await this.call(token, 'users.info', { user: userId });
        const user = parseSlackUserInfo(userId, (result as { user?: unknown }).user);
        if (!user) {
          const outcome: SlackUserInfoResult = { ok: false, reason: 'not_found' };
          this.setUserCache(cacheKey, outcome, USER_INFO_NEGATIVE_TTL_MS);
          return outcome;
        }
        const outcome: SlackUserInfoResult = { ok: true, user };
        this.setUserCache(cacheKey, outcome, USER_INFO_CACHE_TTL_MS);
        return outcome;
      } catch (error) {
        if (error instanceof SlackWriteError) {
          if (error.platform === 'missing_scope') {
            this.setMissingScopeCache(prefix);
            return { ok: false, reason: 'missing_scope' };
          }
          if (error.platform === 'user_not_found') {
            const outcome: SlackUserInfoResult = { ok: false, reason: 'not_found' };
            this.setUserCache(cacheKey, outcome, USER_INFO_NEGATIVE_TTL_MS);
            return outcome;
          }
        }
        return { ok: false, reason: 'unavailable' };
      } finally {
        this.userInFlight.delete(cacheKey);
      }
    })();
    this.userInFlight.set(cacheKey, fetchPromise);
    return (await raceWithSignal(fetchPromise, signal)) ?? { ok: false, reason: 'unavailable' };
  }

  private setUserCache(key: string, result: SlackUserInfoResult, ttlMs: number): void {
    const now = Date.now();
    this.userCache.delete(key);
    if (this.userCache.size >= USER_INFO_CACHE_MAX_ENTRIES) {
      for (const [entryKey, entry] of this.userCache) {
        if (entry.expiresAt <= now) this.userCache.delete(entryKey);
      }
      while (this.userCache.size >= USER_INFO_CACHE_MAX_ENTRIES) {
        const oldest = this.userCache.keys().next().value;
        if (oldest === undefined) break;
        this.userCache.delete(oldest);
      }
    }
    this.userCache.set(key, { result, expiresAt: now + ttlMs });
  }

  private setMissingScopeCache(prefix: string): void {
    const now = Date.now();
    this.userMissingScope.delete(prefix);
    if (this.userMissingScope.size >= USER_INFO_MISSING_SCOPE_MAX_TOKENS) {
      for (const [entryKey, expiresAt] of this.userMissingScope) {
        if (expiresAt <= now) this.userMissingScope.delete(entryKey);
      }
      while (this.userMissingScope.size >= USER_INFO_MISSING_SCOPE_MAX_TOKENS) {
        const oldest = this.userMissingScope.keys().next().value;
        if (oldest === undefined) break;
        this.userMissingScope.delete(oldest);
      }
    }
    this.userMissingScope.set(prefix, now + USER_INFO_NEGATIVE_TTL_MS);
  }

  async listThreadReplies(
    token: string,
    input: {
      channel: string;
      ts: string;
      limit?: number;
      cursor?: string;
      oldest?: string;
      latest?: string;
      inclusive?: boolean;
    },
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
        ...(input.oldest ? { oldest: input.oldest } : {}),
        ...(input.latest ? { latest: input.latest } : {}),
        ...(input.oldest || input.latest ? { inclusive: input.inclusive ?? true } : {}),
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
        const botProfile =
          msg.bot_profile && typeof msg.bot_profile === 'object'
            ? (msg.bot_profile as Record<string, unknown>)
            : undefined;
        const botName =
          sanitizeSlackLabel(botProfile?.name) || sanitizeSlackLabel(msg.username) || undefined;
        const fileNames: string[] = [];
        if (Array.isArray(msg.files)) {
          for (const rawFile of msg.files) {
            if (fileNames.length >= THREAD_FILE_NAMES_MAX) break;
            if (!rawFile || typeof rawFile !== 'object') continue;
            const file = rawFile as Record<string, unknown>;
            const name =
              sanitizeSlackLabel(file.name, THREAD_FILENAME_MAX_POINTS) ||
              sanitizeSlackLabel(file.title, THREAD_FILENAME_MAX_POINTS);
            if (name) fileNames.push(name);
          }
        }
        messages.push({
          ts: msg.ts,
          ...(typeof msg.user === 'string' && msg.user ? { user: msg.user } : {}),
          ...(typeof msg.bot_id === 'string' && msg.bot_id ? { bot_id: msg.bot_id } : {}),
          ...(botName ? { botName } : {}),
          ...(fileNames.length ? { fileNames } : {}),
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
      const reason = 'missing_agent_session_stopped_event_subscription';
      throw new SlackWriteError('permanent', 0, '', reason);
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

  /**
   * Downloads a Slack private file using the bot token without leaking the token off Slack's
   * file hosts. Follows at most 2 validated Slack file redirects and detects missing files:read
   * login redirects/HTML pages cleanly.
   */
  async downloadFile(
    token: string,
    url: string,
    maxBytes: number,
    signal?: AbortSignal,
    expectedMediaType?: string,
  ): Promise<SlackFileDownloadResult> {
    if (!validSlackFileDownloadURL(url, this.config.SLACK_API_BASE_URL) || maxBytes <= 0) {
      return { ok: false, reason: 'download_failed' };
    }
    const timeoutMs = Math.max(SLACK_FILE_DOWNLOAD_TIMEOUT_MS, this.config.API_CALL_TIMEOUT_MS);
    const deadline = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    let current = url;
    for (let hop = 0; hop <= SLACK_FILE_DOWNLOAD_MAX_REDIRECTS; hop++) {
      let response: Response;
      try {
        response = await this.transport(current, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'manual',
          signal: deadline,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        return { ok: false, reason: 'download_failed' };
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) return { ok: false, reason: 'download_failed' };
        let nextUrl: string;
        try {
          nextUrl = new URL(location, current).toString();
        } catch {
          return { ok: false, reason: 'download_failed' };
        }
        if (validSlackFileDownloadURL(nextUrl, this.config.SLACK_API_BASE_URL)) {
          current = nextUrl;
          continue;
        }
        if (isSlackLoginRedirect(nextUrl)) {
          return { ok: false, reason: 'missing_scope' };
        }
        this.logger?.warn('slack_file_redirect_blocked');
        return { ok: false, reason: 'download_failed' };
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, reason: 'missing_scope' };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, reason: 'download_failed' };
      }
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader != null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          await response.body?.cancel().catch(() => {});
          return { ok: false, reason: 'too_large' };
        }
      }
      let bytes: Buffer;
      try {
        bytes = await boundedBody(response, maxBytes);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof Error && error.message === 'Remote response exceeds size limit') {
          return { ok: false, reason: 'too_large' };
        }
        return { ok: false, reason: 'download_failed' };
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (looksLikeSlackLoginHtml(contentType, bytes, expectedMediaType)) {
        return { ok: false, reason: 'missing_scope' };
      }
      return { ok: true, bytes, contentType };
    }
    return { ok: false, reason: 'download_failed' };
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
