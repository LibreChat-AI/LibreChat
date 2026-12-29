import { z } from 'zod';
import { basename } from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { CHANNEL_INBOUND_MAX_FILES } from 'librechat-data-provider';
import type {
  ChannelInboundFileRef,
  ChannelReactionEvent,
  ChannelRunAdmission,
} from 'librechat-data-provider';
import type { ChannelBundle } from './types';
import { validSlackFileDownloadURL } from './slack';

const address = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^:\s/\\]+$/);
const timestamp = z.string().regex(/^\d{1,10}\.\d{1,6}$/);
const assistantThreadSchema = z.object({
  user_id: address,
  channel_id: address,
  thread_ts: timestamp,
  context: z
    .object({
      channel_id: address.optional().catch(undefined),
      team_id: address.optional().catch(undefined),
      enterprise_id: address.nullish().catch(undefined),
    })
    .optional()
    .catch(undefined),
});
const eventSchema = z.object({
  type: z.string(),
  user: address.optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
  text: z.string().max(100000).optional(),
  channel: address.optional(),
  channel_type: z.string().optional(),
  ts: timestamp.optional(),
  thread_ts: timestamp.optional(),
  event_ts: timestamp.optional(),
  reaction: z.string().max(256).optional(),
  item: z.unknown().optional(),
  files: z.array(z.unknown()).optional().catch(undefined),
  assistant_thread: assistantThreadSchema.optional().catch(undefined),
  tab: z.enum(['home', 'messages']).optional().catch(undefined),
  view: z
    .object({ hash: z.string().max(256).optional() })
    .optional()
    .catch(undefined),
});
const authorizationSchema = z.object({
  team_id: address.nullish(),
  enterprise_id: address.nullish(),
});
const orgNormalizedEvents = new Set([
  'agent_session_stopped',
  'assistant_thread_started',
  'assistant_thread_context_changed',
  'app_home_opened',
]);
/**
 * For session and assistant events in a workspace that belongs to an organization, Slack may put
 * the organization in `team_id` and the workspace in `authorizations`. Resolved here, before any
 * binding check, so every transport compares the workspace itself.
 */
const envelopeSchema = z
  .object({
    type: z.literal('event_callback'),
    event_id: z.string().min(1).max(256),
    team_id: address,
    api_app_id: address,
    authorizations: z.array(authorizationSchema).optional().catch(undefined),
    event: eventSchema,
  })
  .transform(({ authorizations, ...envelope }) => {
    if (!orgNormalizedEvents.has(envelope.event.type) || !envelope.team_id.startsWith('E'))
      return envelope;
    const workspace = authorizations?.find((item) => item.enterprise_id === envelope.team_id);
    return workspace?.team_id ? { ...envelope, team_id: workspace.team_id } : envelope;
  });

export type SlackEnvelope = z.infer<typeof envelopeSchema>;
export const SLACK_REQUEST_MAX_BYTES = 1024 * 1024;
export type SlackWebhookRequest =
  | { kind: 'challenge'; challenge: string }
  | { kind: 'event'; envelope: SlackEnvelope }
  | { kind: 'interaction'; payload: unknown };
export type SlackWebhookResult =
  | { ok: true; request: SlackWebhookRequest }
  | {
      ok: false;
      status: 400 | 401 | 413;
      code: 'invalid_signature' | 'invalid_payload' | 'payload_too_large';
      /** Set when a signed event names another workspace or app than this installation. */
      reason?: 'workspace_or_app_mismatch';
    };
export type SlackMessage = {
  kind: 'message';
  /** `input` is empty for file-only messages and for a bare mention of the bot. */
  admission: ChannelRunAdmission;
  /** True when the message had Slack attachments but none with a downloadable Slack-hosted URL. */
  unreadableFiles?: true;
};
export type NormalizedEvent =
  | SlackMessage
  | { kind: 'reaction'; reaction: ChannelReactionEvent }
  | {
      kind: 'stop';
      externalChannelId: string;
      actor: ChannelRunAdmission['actor'];
      externalThreadKey: string;
      eventAt: number;
    }
  | {
      kind: 'assistant_thread';
      action: 'started' | 'context_changed';
      actor: ChannelRunAdmission['actor'];
      externalChannelId: string;
      externalThreadKey: string;
      threadTs: string;
      eventAtUs?: number;
      context?: { channelId?: string; teamId?: string };
    }
  | {
      kind: 'app_home_opened';
      actor: ChannelRunAdmission['actor'];
      tab: 'home' | 'messages';
      externalChannelId?: string;
      viewHash?: string;
    };

export interface SlackSlashCommand {
  teamId: string;
  appId: string;
  userId: string;
  channelId: string;
  command: string;
  text: string;
  responseUrl?: string;
  triggerId?: string;
}

export type SlackSlashCommandResult =
  | { ok: true; command: SlackSlashCommand }
  | {
      ok: false;
      status: 400 | 401 | 413;
      code: 'invalid_signature' | 'invalid_payload' | 'payload_too_large';
    };

export function eventTimestampUs(value: string): number {
  if (!/^\d{1,10}\.\d{1,6}$/.test(value)) throw new Error('Invalid Slack event timestamp');
  const [seconds, fraction] = value.split('.');
  const result = Number(seconds) * 1000000 + Number(fraction.padEnd(6, '0'));
  if (!Number.isSafeInteger(result) || result <= 0)
    throw new Error('Invalid Slack event timestamp');
  return result;
}

export function verifySignature(
  body: Buffer,
  signature: string,
  timestamp: string,
  secret: string,
  toleranceSecs: number,
  now = Date.now(),
): boolean {
  if (
    !secret ||
    !/^\d{1,12}$/.test(timestamp) ||
    !/^v0=[a-f0-9]{64}$/.test(signature) ||
    Math.abs(now / 1000 - Number(timestamp)) > toleranceSecs
  )
    return false;
  const digest = createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest('hex');
  return timingSafeEqual(Buffer.from(signature), Buffer.from('v0=' + digest));
}

export function parseEnvelope(body: unknown, bundle: ChannelBundle): SlackEnvelope {
  const envelope = envelopeSchema.parse(body);
  if (
    envelope.team_id !== bundle.channel.slack.teamId ||
    envelope.api_app_id !== bundle.channel.slack.appId
  )
    throw new Error('Slack workspace or application mismatch');
  return envelope;
}

/** Where an event's envelope can name its workspace besides `team_id`, as organization installs do. */
const originSchema = z.object({
  team_id: z.string().optional().catch(undefined),
  api_app_id: z.string().optional().catch(undefined),
  context_team_id: z.string().optional().catch(undefined),
  authorizations: z
    .array(z.object({ team_id: z.string().optional().catch(undefined) }))
    .optional()
    .catch(undefined),
});

/** Says which part of an event's binding did not match, for a log line: never an ID itself. */
export function bindingMismatch(
  body: unknown,
  slack: Pick<ChannelBundle['channel']['slack'], 'teamId' | 'appId'>,
): Record<'app' | 'team' | 'contextTeam' | 'authorizedTeam', string> {
  const origin = originSchema.safeParse(body).data;
  const team = (id: string | undefined): string => {
    if (!id) return 'missing';
    if (id === slack.teamId) return 'match';
    return id.startsWith('E') ? 'organization' : 'other';
  };
  let app = 'missing';
  if (origin?.api_app_id) app = origin.api_app_id === slack.appId ? 'match' : 'other';
  return {
    app,
    team: team(origin?.team_id),
    contextTeam: team(origin?.context_team_id),
    authorizedTeam: team(origin?.authorizations?.[0]?.team_id),
  };
}

export interface SlackWebhookSecurity {
  signingSecret: string;
  signatureToleranceSeconds: number;
}

const challengeSchema = z.object({
  type: z.literal('url_verification'),
  challenge: z.string().min(1).max(2048),
});
const appIdSchema = z.string().regex(/^A[A-Z0-9]{1,255}$/);
const namedApp = z.object({ api_app_id: appIdSchema });
const shortcutSchema = z.object({
  type: z.literal('message_action'),
  team: z.object({ id: z.string().regex(/^[\w-]{1,256}$/) }),
});
/* The oldest a signature may ever be: the most `signatureToleranceSeconds` can be set to. */
const UNNAMED_AGE_SECONDS = 300;

/** Slack sends one payload field for interactions and a small fixed set for slash commands.
 * Bound the number of fields before the untrusted form decoder allocates or decodes them.
 */
export function readSlackRoutingForm(body: Buffer): URLSearchParams | undefined {
  const maxFields = 128;
  let separator = -1;
  for (let field = 0; field < maxFields; field++) {
    separator = body.indexOf(0x26, separator + 1); // '&'
    if (separator === -1) return new URLSearchParams(body.toString());
  }
}

/** Only a routing hint. The original bytes must still pass signature verification. */
export function readSlackRoutingHint(
  kind: 'events' | 'interactions' | 'commands',
  body: Buffer,
  form?: URLSearchParams,
): { appId?: string; teamId?: string; challenge?: string } {
  try {
    if (kind === 'commands') {
      return { appId: appIdSchema.parse(form?.get('api_app_id')) };
    }
    const value: unknown = JSON.parse(
      kind === 'events' ? body.toString() : (form?.get('payload') ?? ''),
    );
    const named = namedApp.safeParse(value);
    if (named.success) return { appId: named.data.api_app_id };
    if (kind === 'events') return { challenge: challengeSchema.parse(value).challenge };
    return { teamId: shortcutSchema.parse(value).team.id };
  } catch {
    return {};
  }
}

/** Unnamed callbacks must have the shape and age of a real address check or message shortcut. */
export function unnamedSlackRequest(
  kind: 'events' | 'interactions' | 'commands',
  hint: { challenge?: string; teamId?: string },
  headers: { timestamp: string; contentType?: unknown },
  now = Date.now(),
): { challenge?: string; teamId?: string } | undefined {
  if (Math.abs(now / 1000 - Number(headers.timestamp)) > UNNAMED_AGE_SECONDS) return undefined;
  if (typeof headers.contentType !== 'string') return undefined;
  const type = headers.contentType.split(';')[0].trim();
  if (kind === 'events' && type === 'application/json' && hint.challenge !== undefined) {
    return { challenge: hint.challenge };
  }
  if (
    kind === 'interactions' &&
    type === 'application/x-www-form-urlencoded' &&
    hint.teamId !== undefined
  ) {
    return { teamId: hint.teamId };
  }
}

/** Authenticate original bytes before any workspace lookup or URL-verification acknowledgement. */
export function parseSignedWebhook(
  body: Buffer,
  headers: { signature?: unknown; timestamp?: unknown; contentType?: unknown },
  security: SlackWebhookSecurity,
  interactive: boolean,
  now = Date.now(),
): SlackWebhookResult {
  if (body.byteLength > SLACK_REQUEST_MAX_BYTES)
    return { ok: false, status: 413, code: 'payload_too_large' };
  if (
    typeof headers.signature !== 'string' ||
    typeof headers.timestamp !== 'string' ||
    !verifySignature(
      body,
      headers.signature,
      headers.timestamp,
      security.signingSecret,
      security.signatureToleranceSeconds,
      now,
    )
  )
    return { ok: false, status: 401, code: 'invalid_signature' };
  try {
    if (interactive) {
      if (
        typeof headers.contentType !== 'string' ||
        headers.contentType.split(';')[0].trim() !== 'application/x-www-form-urlencoded'
      )
        return { ok: false, status: 400, code: 'invalid_payload' };
      const form = new URLSearchParams(body.toString());
      if (form.getAll('payload').length !== 1)
        return { ok: false, status: 400, code: 'invalid_payload' };
      const payload: unknown = JSON.parse(form.get('payload') ?? '');
      return { ok: true, request: { kind: 'interaction', payload } };
    }
    const value: unknown = JSON.parse(body.toString());
    const challenge = challengeSchema.safeParse(value);
    if (challenge.success)
      return { ok: true, request: { kind: 'challenge', challenge: challenge.data.challenge } };
    return { ok: true, request: { kind: 'event', envelope: envelopeSchema.parse(value) } };
  } catch {
    return { ok: false, status: 400, code: 'invalid_payload' };
  }
}

/** Authenticate and parse a Slack slash command form-urlencoded webhook. */
export function parseSlashCommand(
  body: Buffer,
  headers: { signature?: unknown; timestamp?: unknown; contentType?: unknown },
  security: SlackWebhookSecurity,
  now = Date.now(),
): SlackSlashCommandResult {
  if (body.byteLength > SLACK_REQUEST_MAX_BYTES)
    return { ok: false, status: 413, code: 'payload_too_large' };
  if (
    typeof headers.signature !== 'string' ||
    typeof headers.timestamp !== 'string' ||
    !verifySignature(
      body,
      headers.signature,
      headers.timestamp,
      security.signingSecret,
      security.signatureToleranceSeconds,
      now,
    )
  )
    return { ok: false, status: 401, code: 'invalid_signature' };
  if (
    typeof headers.contentType !== 'string' ||
    headers.contentType.split(';')[0].trim() !== 'application/x-www-form-urlencoded'
  )
    return { ok: false, status: 400, code: 'invalid_payload' };
  const form = new URLSearchParams(body.toString());
  const parsed = z
    .object({
      teamId: address,
      appId: address,
      userId: address,
      channelId: address,
      command: z.string().min(1).max(64).startsWith('/'),
      text: z.string().max(4000),
      responseUrl: z.string().max(2048).optional(),
      triggerId: z.string().max(512).optional(),
    })
    .safeParse({
      teamId: form.get('team_id') ?? '',
      appId: form.get('api_app_id') ?? '',
      userId: form.get('user_id') ?? '',
      channelId: form.get('channel_id') ?? '',
      command: form.get('command') ?? '',
      text: form.get('text') ?? '',
      responseUrl: form.get('response_url') || undefined,
      triggerId: form.get('trigger_id') || undefined,
    });
  if (!parsed.success) return { ok: false, status: 400, code: 'invalid_payload' };
  return { ok: true, command: parsed.data };
}

/** The manual gateway additionally binds every accepted event to its configured installation. */
export function parseWebhookRequest(
  body: Buffer,
  headers: { signature?: unknown; timestamp?: unknown; contentType?: unknown },
  bundle: ChannelBundle,
  interactive: boolean,
  now = Date.now(),
): SlackWebhookResult {
  const result = parseSignedWebhook(
    body,
    headers,
    {
      signingSecret: bundle.credentials.signingSecret ?? '',
      signatureToleranceSeconds: bundle.gateway.signatureToleranceSeconds,
    },
    interactive,
    now,
  );
  if (!result.ok) return result;
  if (bundle.gateway.transport !== 'webhook')
    return { ok: false, status: 400, code: 'invalid_payload' };
  if (
    result.request.kind === 'event' &&
    (result.request.envelope.team_id !== bundle.channel.slack.teamId ||
      result.request.envelope.api_app_id !== bundle.channel.slack.appId)
  )
    return {
      ok: false,
      status: 400,
      code: 'invalid_payload',
      reason: 'workspace_or_app_mismatch',
    };
  return result;
}

export function normalizeEvent(
  envelope: SlackEnvelope,
  bundle: { channel: Pick<ChannelBundle['channel'], 'slack'> },
  slackApiBase = 'https://slack.com/api',
): NormalizedEvent | null {
  const event = envelope.event;
  const bot = bundle.channel.slack.botUserId;
  if (
    event.type === 'assistant_thread_started' ||
    event.type === 'assistant_thread_context_changed'
  ) {
    const thread = event.assistant_thread;
    if (!thread || thread.user_id === bot) return null;
    const context = {
      ...(thread.context?.channel_id ? { channelId: thread.context.channel_id } : {}),
      ...(thread.context?.team_id ? { teamId: thread.context.team_id } : {}),
    };
    const eventAtUs = event.event_ts ? eventTimestampUs(event.event_ts) : undefined;
    return {
      kind: 'assistant_thread',
      action: event.type === 'assistant_thread_started' ? 'started' : 'context_changed',
      actor: {
        teamId: envelope.team_id,
        appId: envelope.api_app_id,
        externalUserId: thread.user_id,
      },
      externalChannelId: thread.channel_id,
      externalThreadKey: `${thread.channel_id}:${thread.thread_ts}`,
      threadTs: thread.thread_ts,
      ...(eventAtUs == null ? {} : { eventAtUs }),
      ...(Object.keys(context).length ? { context } : {}),
    };
  }
  if (event.type === 'app_home_opened') {
    if (!event.user || event.bot_id || event.user === bot) return null;
    return {
      kind: 'app_home_opened',
      actor: {
        teamId: envelope.team_id,
        appId: envelope.api_app_id,
        externalUserId: event.user,
      },
      tab: event.tab ?? 'home',
      ...(event.channel ? { externalChannelId: event.channel } : {}),
      ...(event.view?.hash ? { viewHash: event.view.hash } : {}),
    };
  }
  const reaction = event.type === 'reaction_added' || event.type === 'reaction_removed';
  if (!reaction && event.type !== 'agent_session_stopped') {
    return normalizeMessage(envelope, bot, slackApiBase);
  }
  if (!event.user || event.bot_id || event.user === bot) return null;
  if (reaction) {
    const item = z
      .object({ type: z.literal('message'), channel: address, ts: timestamp })
      .safeParse(event.item);
    if (!item.success || !event.reaction || !event.event_ts) return null;
    return {
      kind: 'reaction',
      reaction: {
        eventId: envelope.event_id,
        eventTimestampUs: eventTimestampUs(event.event_ts),
        externalMessageKey: `${item.data.channel}:${item.data.ts}`,
        externalUserId: event.user,
        reaction: event.reaction,
        action: event.type === 'reaction_added' ? 'added' : 'removed',
      },
    };
  }
  if (!event.channel || !event.thread_ts || !event.event_ts)
    throw new Error('Invalid native Stop event');
  return {
    kind: 'stop',
    externalChannelId: event.channel,
    actor: {
      teamId: envelope.team_id,
      appId: envelope.api_app_id,
      externalUserId: event.user,
    },
    externalThreadKey: `${event.channel}:${event.thread_ts}`,
    eventAt: Math.floor(eventTimestampUs(event.event_ts) / 1000),
  };
}

export function isSlackMessage(event: SlackEnvelope['event']): boolean {
  return event.type === 'app_mention' || (event.type === 'message' && event.channel_type === 'im');
}

/** The subtypes a person writes: with a file, a thread reply also sent to the channel, `/me`. */
const WRITTEN_SUBTYPES = new Set(['file_share', 'thread_broadcast', 'me_message']);

/** Slack marks edits, joins and other notices with a subtype, and some messages of a person too. */
export function isSlackNotice(event: SlackEnvelope['event']): boolean {
  return Boolean(event.subtype) && !WRITTEN_SUBTYPES.has(event.subtype ?? '');
}

const UNSUPPORTED_SLACK_FILE_MODES = new Set([
  'tombstone',
  'external',
  'space',
  'quip',
  'docs',
  'canvas',
]);
const SLACK_FILETYPE_TO_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  text: 'text/plain',
  markdown: 'text/markdown',
  md: 'text/markdown',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  xml: 'text/xml',
  html: 'text/html',
  css: 'text/css',
  javascript: 'text/javascript',
  js: 'text/javascript',
  typescript: 'application/typescript',
  ts: 'application/typescript',
  python: 'text/x-python',
  py: 'text/x-python',
  sql: 'application/sql',
  shell: 'application/x-sh',
  sh: 'application/x-sh',
};
const MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
const rawSlackFileSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[\w:.-]+$/),
  name: z.string().max(255).optional().catch(undefined),
  title: z.string().max(255).optional().catch(undefined),
  mimetype: z.string().max(128).optional().catch(undefined),
  filetype: z.string().max(64).optional().catch(undefined),
  size: z.number().int().nonnegative().max(1_000_000_000).optional().catch(undefined),
  mode: z.string().min(1).max(64).optional().catch(undefined),
  url_private_download: z.string().max(2048).optional().catch(undefined),
  url_private: z.string().max(2048).optional().catch(undefined),
});

function sanitizeInboundFilename(raw?: string): string {
  if (!raw) return 'attachment';
  const leaf = basename(raw.replace(/\\/g, '/'))
    .replace(/[\p{Cc}\p{Cf}]+/gu, '')
    .trim()
    .slice(0, 180);
  return leaf || 'attachment';
}

function inferInboundMediaType(file: z.infer<typeof rawSlackFileSchema>): string {
  const rawMime = file.mimetype?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (rawMime && MIME_RE.test(rawMime)) return rawMime;
  const filetype = file.filetype?.trim().toLowerCase() ?? '';
  if (filetype && SLACK_FILETYPE_TO_MIME[filetype]) return SLACK_FILETYPE_TO_MIME[filetype];
  if (file.mode === 'snippet') return 'text/plain';
  return 'application/octet-stream';
}

function extractInboundFiles(
  rawFiles: unknown[] | undefined,
  slackApiBase: string,
): { files: ChannelInboundFileRef[]; overflowFiles: number; unreadableFiles: number } {
  if (!rawFiles?.length) {
    return { files: [], overflowFiles: 0, unreadableFiles: 0 };
  }
  const files: ChannelInboundFileRef[] = [];
  const seen = new Set<string>();
  let overflowFiles = 0;
  let unreadableFiles = 0;
  for (const item of rawFiles.slice(0, 100)) {
    const parsed = rawSlackFileSchema.safeParse(item);
    if (!parsed.success) {
      unreadableFiles = Math.min(100, unreadableFiles + 1);
      continue;
    }
    const file = parsed.data;
    if (seen.has(file.id)) continue;
    if (file.mode && UNSUPPORTED_SLACK_FILE_MODES.has(file.mode.toLowerCase())) {
      seen.add(file.id);
      unreadableFiles = Math.min(100, unreadableFiles + 1);
      continue;
    }
    let downloadUrl: string | undefined;
    if (
      file.url_private_download &&
      validSlackFileDownloadURL(file.url_private_download, slackApiBase)
    ) {
      downloadUrl = file.url_private_download;
    } else if (file.url_private && validSlackFileDownloadURL(file.url_private, slackApiBase)) {
      downloadUrl = file.url_private;
    }
    if (!downloadUrl) {
      seen.add(file.id);
      unreadableFiles = Math.min(100, unreadableFiles + 1);
      continue;
    }
    seen.add(file.id);
    if (files.length >= CHANNEL_INBOUND_MAX_FILES) {
      overflowFiles = Math.min(100, overflowFiles + 1);
      continue;
    }
    files.push({
      externalFileId: file.id,
      filename: sanitizeInboundFilename(file.name ?? file.title),
      mediaType: inferInboundMediaType(file),
      bytes: file.size ?? 0,
      downloadUrl,
      ...(file.mode ? { mode: file.mode } : {}),
    });
  }
  return {
    files,
    overflowFiles,
    unreadableFiles,
  };
}

export function normalizeMessage(
  envelope: SlackEnvelope,
  bot: string,
  slackApiBase = 'https://slack.com/api',
): SlackMessage | null {
  const event = envelope.event;
  if (
    !event.user ||
    event.bot_id ||
    event.user === bot ||
    !event.channel ||
    !event.ts ||
    isSlackNotice(event) ||
    !isSlackMessage(event)
  )
    return null;
  const text = event.text ?? '';
  const mention = `<@${bot}>`;
  const message = text.split(mention).join('').trim();
  const { files, overflowFiles, unreadableFiles } = extractInboundFiles(event.files, slackApiBase);
  /** A bare mention is kept with an empty `input`, so that the gateway can ask what is wanted. */
  if (!message && !files.length && !unreadableFiles && !text.includes(mention)) return null;
  return {
    kind: 'message',
    ...(unreadableFiles > 0 && !files.length ? { unreadableFiles: true as const } : {}),
    admission: {
      eventId: envelope.event_id,
      externalChannelId: event.channel,
      externalThreadKey: `${event.channel}:${event.thread_ts ?? event.ts}`,
      externalMessageKey: `${event.channel}:${event.ts}`,
      actor: {
        teamId: envelope.team_id,
        appId: envelope.api_app_id,
        externalUserId: event.user,
      },
      input: message,
      ...(files.length ? { files } : {}),
      ...(overflowFiles > 0 ? { overflowFiles } : {}),
      ...(unreadableFiles > 0 ? { unreadableFiles } : {}),
    },
  };
}
