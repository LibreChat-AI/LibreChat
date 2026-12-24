import { z } from 'zod';
import type { Request } from 'express';
import type { ChatTurnEventBinding, ChatTurnOrigin, ChatTurnSchedule } from '../chat/origin';
import type { SealedPrivateText } from '~/protection/private/submission';
import type { ConfirmedHandoff } from '~/conversations/handoff';
import type { FixedDispatch } from '~/schedules/dispatch';
import type { RunTicketClaims } from './ticket';
import { readConfirmedHandoff, restoreConfirmedHandoff } from '~/conversations/handoffHttp';
import { readSealedPrivateText, restorePrivateText } from '~/protection/private/submission';
import { readAgentStartupArrival, restoreAgentStartupArrival } from '../startup';
import { readFixedDispatch, restoreFixedDispatch } from '~/schedules/dispatch';
import { readChatTurnOrigin, restoreChatTurnOrigin } from '../chat/origin';

/** Where the web process has the routes of each protocol. */
const ROUTES = { chat: '/api/agents/chat', handoff: '/api/agents/session-handoff' } as const;

type TurnProtocol = keyof typeof ROUTES;

/** Whether it is a turn a person or the server's own trigger sent, not a caller of the API. */
export const isTurn = (protocol: string): protocol is TurnProtocol =>
  protocol === 'chat' || protocol === 'handoff';

/** What the chat route's ingress established about a turn, which no body may say. */
export interface ChatTurnRecord {
  /** The turn's own route below the one of its protocol, such as `/resume`. */
  path: string;
  origin: ChatTurnOrigin;
  /** How the person signed in, which decides whose tokens the run may use. */
  authStrategy?: string;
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
  origin: originSchema,
  authStrategy: z.string().optional(),
  arrivedAt: z.number().optional(),
  dispatch: dispatchSchema.optional(),
  privateText: privateTextSchema.optional(),
  handoff: handoffSchema.optional(),
} satisfies Fields<ChatTurnRecord>);

export type TurnRequest = Request & { authStrategy?: string };

/** Fails for a request whose sender nobody has established, rather than taking it for a person. */
export function createTurnRecord(req: TurnRequest): ChatTurnRecord {
  const origin = readChatTurnOrigin(req);
  if (!origin) throw new Error('A chat turn needs its origin to be handed over');
  const { authStrategy } = req;
  const arrivedAt = readAgentStartupArrival(req);
  const dispatch = readFixedDispatch(req);
  const privateText = readSealedPrivateText(req);
  const handoff = readConfirmedHandoff(req);
  return {
    /** Without the query: no chat turn reads one, and there it would not have been sanitized. */
    path: req.path,
    origin,
    ...(authStrategy ? { authStrategy } : {}),
    ...(arrivedAt == null ? {} : { arrivedAt }),
    ...(dispatch ? { dispatch } : {}),
    ...(privateText ? { privateText } : {}),
    ...(handoff ? { handoff } : {}),
  };
}

/** Whose sign-in a tool of this turn may use. Goes on its ticket, for the web process alone. */
export function readSignIn({
  authStrategy,
  sessionID,
}: TurnRequest): Pick<RunTicketClaims, 'authStrategy' | 'sessionId'> {
  return {
    ...(authStrategy ? { authStrategy } : {}),
    ...(authStrategy === 'openidJwt' && sessionID ? { sessionId: sessionID } : {}),
  };
}

export interface TurnDependencies {
  /** The key private text is sealed with. */
  getTextKey: () => string;
}

/** Makes a handed-over request the chat turn it was where it arrived. */
export function restoreTurn(
  req: TurnRequest,
  turn: ChatTurnRecord,
  { getTextKey }: TurnDependencies,
  protocol: TurnProtocol,
): void {
  const { path, origin, authStrategy, arrivedAt, dispatch, privateText } = turn;
  const base = ROUTES[protocol];
  req.url = path;
  req.baseUrl = base;
  req.originalUrl = path === '/' ? base : `${base}${path}`;
  restoreChatTurnOrigin(req, origin);
  if (authStrategy) req.authStrategy = authStrategy;
  if (arrivedAt != null) restoreAgentStartupArrival(req, arrivedAt);
  if (dispatch) restoreFixedDispatch(req, dispatch);
  if (privateText) restorePrivateText(req, privateText, getTextKey());
  if (turn.handoff) restoreConfirmedHandoff(req, turn.handoff);
}
