import { z } from 'zod';
import type { Request } from 'express';
import type { ChatTurnEventBinding, ChatTurnOrigin, ChatTurnSchedule } from '../chat/origin';
import type { SealedPrivateText } from '~/protection/private/submission';
import type { ConfirmedHandoff } from '~/conversations/handoff';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import type { FixedDispatch } from '~/schedules/dispatch';
import { readConfirmedHandoff, restoreConfirmedHandoff } from '~/conversations/handoffHttp';
import { readSealedPrivateText, restorePrivateText } from '~/protection/private/submission';
import { bindUpstreamTokens, refuseUpstreamTokens } from '~/auth/openid/upstream';
import { readAgentStartupArrival, restoreAgentStartupArrival } from '../startup';
import { readFixedDispatch, restoreFixedDispatch } from '~/schedules/dispatch';
import { readChatTurnOrigin, restoreChatTurnOrigin } from '../chat/origin';
import { isTextKey } from '~/protection/private/crypto';
import { readTextKey } from './keys';

/** Where the web process has the routes of each protocol. */
const ROUTES = { chat: '/api/agents/chat', handoff: '/api/agents/session-handoff' } as const;

/** Read by `getRequestedGenerationProtocol` in the chat controllers. */
const VERSION_QUERY = 'generationProtocolVersion';

type TurnProtocol = keyof typeof ROUTES;

/** Whether it is a turn a person or the server's own trigger sent, not a caller of the API. */
export const isTurn = (protocol: string): protocol is TurnProtocol =>
  protocol === 'chat' || protocol === 'handoff';

/** What the chat route's ingress established about a turn, which no body may say. */
export interface ChatTurnRecord {
  /** The turn's own route below the one of its protocol, such as `/resume`. */
  path: string;
  /**
   * The protocol version the query string names. It is all that a turn reads there, so the rest
   * is left behind. A body and a header can name one too, and the lowest counts.
   */
  protocolVersion?: string;
  origin: ChatTurnOrigin;
  /** How the person signed in, as `req.authStrategy` names it. */
  authStrategy?: string;
  /** The web process has the person's own tokens for this turn, and gives them when it asks. */
  hasTokens?: true;
  /** When the web process took the request, in milliseconds since 1970. */
  arrivedAt?: number;
  /** The occurrence whose signed dispatch was checked. */
  dispatch?: FixedDispatch;
  privateText?: SealedPrivateText;
  /** The copied chat whose first turn this is. */
  handoff?: ConfirmedHandoff;
}

/** One schema per field, so that a field the origin gains and this lacks does not compile. */
type Fields<T> = { [Key in keyof T]-?: z.ZodType<T[Key]> };

const scheduleSchema = z.object({
  scheduleId: z.string().min(1),
  scheduledFor: z.string().optional(),
  manual: z.boolean(),
  configRevision: z.number().optional(),
  workspaceDefaults: z.literal(true).optional(),
  retryConversationId: z.string().optional(),
  checkedServers: z.array(z.string()).optional(),
  skippedServers: z.array(z.string()).optional(),
  signInServers: z.array(z.string()).optional(),
} satisfies Fields<ChatTurnSchedule>);

const bindingSchema = z.object({
  bindingId: z.string(),
  parentConversationId: z.string(),
  parentAgentId: z.string().optional(),
  tenantId: z.string().optional(),
} satisfies Fields<ChatTurnEventBinding>);

const originSchema = z.object({
  kind: z.enum(['user', 'schedule', 'queued', 'event']),
  schedule: scheduleSchema.optional(),
  eventBinding: bindingSchema.optional(),
  delivery: z.record(z.string(), z.unknown()).optional(),
  concurrencyExempt: z.literal(true).optional(),
} satisfies Fields<ChatTurnOrigin>);

const dispatchSchema = z.object({
  scheduleId: z.string(),
  scheduledFor: z.coerce.date(),
  userId: z.string(),
  tenantId: z.string().optional(),
  conversationId: z.string(),
  deliveryKey: z.string(),
  agentId: z.string(),
  configRevision: z.number().optional(),
  anchor: z.string(),
} satisfies Fields<FixedDispatch>);

const privateTextSchema = z.object({
  userId: z.string(),
  tenantId: z.string(),
  revision: z.string(),
  text: z.string(),
  envelope: z.string(),
  key: z
    .base64()
    .refine((key) => isTextKey(Buffer.from(key, 'base64')))
    .optional(),
} satisfies Fields<SealedPrivateText>);

const handoffSchema = z.object({
  id: z.string().min(1),
  conversationId: z.string().min(1),
  parentMessageId: z.string().min(1),
  inputDigest: z.string(),
  textDigest: z.string(),
} satisfies Fields<ConfirmedHandoff>);

export const turnSchema: z.ZodType<ChatTurnRecord> = z.object({
  path: z.string().startsWith('/'),
  protocolVersion: z.string().optional(),
  origin: originSchema,
  authStrategy: z.string().optional(),
  hasTokens: z.literal(true).optional(),
  arrivedAt: z.number().optional(),
  dispatch: dispatchSchema.optional(),
  privateText: privateTextSchema.optional(),
  handoff: handoffSchema.optional(),
} satisfies Fields<ChatTurnRecord>);

export type TurnRequest = Request & { authStrategy?: string };

/** Fails for a request whose sender nobody has established, rather than taking it for a person. */
export function createTurnRecord(req: TurnRequest, hasTokens?: boolean): ChatTurnRecord {
  const origin = readChatTurnOrigin(req);
  if (!origin) throw new Error('A chat turn needs its origin to be handed over');
  const { authStrategy } = req;
  const arrivedAt = readAgentStartupArrival(req);
  const dispatch = readFixedDispatch(req);
  const privateText = readSealedPrivateText(req);
  const handoff = readConfirmedHandoff(req);
  const { [VERSION_QUERY]: version } = req.query;
  return {
    path: req.path,
    /** One that is no single value stays unreadable, which counts as the oldest version. */
    ...(version == null ? {} : { protocolVersion: typeof version === 'string' ? version : '' }),
    origin,
    ...(authStrategy ? { authStrategy } : {}),
    ...(hasTokens ? { hasTokens } : {}),
    ...(arrivedAt == null ? {} : { arrivedAt }),
    ...(dispatch ? { dispatch } : {}),
    ...(privateText ? { privateText } : {}),
    ...(handoff ? { handoff } : {}),
  };
}

export interface TurnDependencies {
  /** Asks the web process for the person's tokens. */
  signIn: () => { source: () => UpstreamTokenProvider } | undefined;
}

/** Makes a handed-over request the chat turn it was where it arrived. */
export function restoreTurn(
  req: TurnRequest,
  turn: ChatTurnRecord,
  { signIn }: TurnDependencies,
  protocol: TurnProtocol,
  userId: string,
): void {
  const { path, protocolVersion, origin, authStrategy, hasTokens } = turn;
  const { arrivedAt, dispatch, privateText } = turn;
  const base = ROUTES[protocol];
  const query =
    protocolVersion == null ? '' : `?${new URLSearchParams({ [VERSION_QUERY]: protocolVersion })}`;
  req.url = path + query;
  req.baseUrl = base;
  req.originalUrl = (path === '/' ? base : base + path) + query;
  restoreChatTurnOrigin(req, origin);
  if (authStrategy) req.authStrategy = authStrategy;
  if (hasTokens || authStrategy === 'openidJwt') {
    const tokens = hasTokens ? signIn()?.source() : undefined;
    bindUpstreamTokens(req, userId, tokens ?? refuseUpstreamTokens);
  }
  if (arrivedAt != null) restoreAgentStartupArrival(req, arrivedAt);
  if (dispatch) restoreFixedDispatch(req, dispatch);
  if (privateText) restorePrivateText(req, privateText, readTextKey() ?? '');
  if (turn.handoff) restoreConfirmedHandoff(req, turn.handoff);
}
