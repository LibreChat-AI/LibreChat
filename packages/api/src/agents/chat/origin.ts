import type { Request, Response, NextFunction } from 'express';

/**
 * The source type of a delivery an event subscription matched. Only code inside the server
 * enqueues one: the public event route stamps every delivery it takes with the API key.
 */
export const SUBSCRIPTION_SOURCE = 'subscription';

/** The event source of a message sent in Discord. The server stamps it, never the sender. */
export const DISCORD_EVENT_SOURCE = 'discord';
export const DISCORD_ASK_EVENT = 'discord.ask';

/** The admission source of a turn its owner queued while another one ran. */
export const AGENT_QUEUED_TURN_SOURCE = 'agent-queued-turn';
export const AGENT_QUEUED_TURN_EVENT = 'agent.queued-turn';

/**
 * Who sent this request. Not who started the run: a person's answer to a scheduled run's
 * question is `user`, with `ChatTurnOrigin.schedule` set.
 *
 * - `user`: a signed-in person, on a new turn or on a resume;
 * - `schedule`: the trigger host, for one occurrence of a schedule;
 * - `queued`: the trigger host, for a turn its owner queued earlier;
 * - `event`: the trigger host, for anything else: an event, or a task that reports back.
 *
 * `AgentTurnOrigin` (`agents/plan.ts`) says what a turn is to the run's history, and
 * `resolveAgentTurnExecutionPlan` there is the one place that derives it from this.
 */
export type ChatTurnKind = 'user' | 'schedule' | 'queued' | 'event';

/** The occurrence a run belongs to, from its verified trigger or from its saved job. */
export interface ChatTurnSchedule {
  readonly scheduleId: string;
  /** Missing only for a person's resume of a job that was saved without it. */
  readonly scheduledFor?: string;
  /** The owner started the occurrence by hand, so it counts against their limits. */
  readonly manual: boolean;
  readonly configRevision?: number;
  readonly workspaceDefaults?: true;
  readonly retryConversationId?: string;
  /** Every MCP server the occurrence's readiness check covered, skipped or not. */
  readonly checkedServers?: readonly string[];
  /** The servers the occurrence goes without. */
  readonly skippedServers?: readonly string[];
  /** The skipped servers that need their owner to sign in. */
  readonly signInServers?: readonly string[];
}

/** The event actor a turn continues, once its binding and parent were read and checked. */
export interface ChatTurnEventBinding {
  readonly bindingId: string;
  readonly parentConversationId: string;
  /** Missing on an actor whose thread was saved without it. */
  readonly parentAgentId?: string;
  readonly tenantId?: string;
}

/**
 * What the server established about a chat turn before the run: plain JSON, built by
 * `buildChatTurnOrigin` where the request comes in, and never changed in place.
 */
export interface ChatTurnOrigin {
  readonly kind: ChatTurnKind;
  readonly schedule?: ChatTurnSchedule;
  readonly eventBinding?: ChatTurnEventBinding;
  /**
   * What the trigger host sent with the turn: the event, the completion marker, the queue
   * admission. The host is verified, the content is not: an event's text and type come from
   * outside systems, so this is untrusted data in a trusted record. Never set for `user`.
   */
  readonly delivery?: Readonly<Record<string, unknown>>;
  /** The run takes no slot of its owner's concurrency limit, so it must not give one back. */
  readonly concurrencyExempt?: true;
}

/** What each ingress step verified. Nothing here may be read from an unverified body. */
export interface ChatTurnFacts {
  /** The request carried a verified trigger token. Only this makes a turn other than `user`. */
  triggered: boolean;
  /** Read from the verified trigger, or from the saved job of the run a person resumes. */
  schedule?: ChatTurnSchedule;
  /** Read from the database. */
  eventBinding?: ChatTurnEventBinding;
  /** The request body. Ignored unless `triggered`. */
  body?: unknown;
}

/** Body fields only the trigger host may send, and `ChatTurnOrigin.delivery` keeps. */
const DELIVERY_FIELDS = [
  'agentTrigger',
  'agentEvent',
  'agentEventDelivery',
  'agentCompletion',
  'agentContinuationAdmission',
  'newConversationId',
  'pluginContext',
  'sessionRunBudget',
  'sessionRecipient',
  'fixedDispatchVersion',
] as const;

/**
 * Body fields the server writes or only the trigger host may send. A chat envelope's payload
 * has none of them: `ChatTurnOrigin` carries what a run needs of them.
 */
export const SERVER_BODY_FIELDS: ReadonlySet<string> = new Set([
  ...DELIVERY_FIELDS,
  'scheduleId',
  'scheduledFor',
  'scheduleConfigRevision',
  'endpointOption',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isQueued(body: unknown): boolean {
  const admission = isRecord(body) ? body.agentContinuationAdmission : undefined;
  return isRecord(admission) && admission.source === AGENT_QUEUED_TURN_SOURCE;
}

/** The one place a turn's kind is decided. The body is looked at only for a verified trigger. */
function toKind(triggered: boolean, scheduled: boolean, body: unknown): ChatTurnKind {
  if (!triggered) return 'user';
  if (scheduled) return 'schedule';
  return isQueued(body) ? 'queued' : 'event';
}

function toDelivery(body: unknown): ChatTurnOrigin['delivery'] {
  if (!isRecord(body)) return undefined;
  const delivery: Record<string, unknown> = {};
  for (const field of DELIVERY_FIELDS) {
    if (body[field] !== undefined) delivery[field] = body[field];
  }
  return Object.keys(delivery).length > 0 ? Object.freeze(delivery) : undefined;
}

/** Makes every `ChatTurnOrigin`, from facts the ingress step that calls it has verified. */
export function buildChatTurnOrigin(facts: ChatTurnFacts): ChatTurnOrigin {
  const { triggered, schedule, eventBinding, body } = facts;
  const kind = toKind(triggered, schedule != null, body);
  const delivery = triggered ? toDelivery(body) : undefined;
  return Object.freeze({
    kind,
    ...(schedule && { schedule: Object.freeze({ ...schedule }) }),
    ...(eventBinding && { eventBinding: Object.freeze({ ...eventBinding }) }),
    ...(delivery && { delivery }),
    ...(kind === 'schedule' && schedule?.manual !== true && { concurrencyExempt: true as const }),
  });
}

/**
 * Where a request keeps its origin. A symbol, so no JSON body can name it; registered, so that
 * each entry of this package finds the same one. It survives `{ ...req }` and
 * `Object.create(req)`, which is how code here copies a request.
 */
const ORIGIN: unique symbol = Symbol.for('librechat.chat.origin');

interface OriginCarrier {
  readonly [ORIGIN]?: ChatTurnOrigin;
}

/** Any request, or a copy or stand-in of one. */
type Carrier = OriginCarrier | object | null | undefined;

/** The origin an ingress step put on the request. Undefined where none has looked yet. */
export function readChatTurnOrigin(req: Carrier): ChatTurnOrigin | undefined {
  return req != null && ORIGIN in req ? req[ORIGIN] : undefined;
}

/** Puts a turn's origin on its request. For the ingress step that checks the trigger token. */
export function captureChatTurnOrigin(req: object, facts: ChatTurnFacts): ChatTurnOrigin {
  const origin = buildChatTurnOrigin(facts);
  Object.assign(req, { [ORIGIN]: origin });
  return origin;
}

/** Puts back the origin another process of this server built, for a run it handed over. */
export function restoreChatTurnOrigin(req: object, origin: ChatTurnOrigin): void {
  Object.assign(req, { [ORIGIN]: Object.freeze({ ...origin }) });
}

/**
 * Adds what a later ingress step read from the saved run or the database. It never changes who
 * sent the request, nor whether the request takes a slot of the concurrency limit.
 */
export function extendChatTurnOrigin(
  req: object,
  { schedule, eventBinding }: Pick<ChatTurnFacts, 'schedule' | 'eventBinding'>,
): ChatTurnOrigin {
  const origin: ChatTurnOrigin = Object.freeze({
    ...(readChatTurnOrigin(req) ?? buildChatTurnOrigin({ triggered: false })),
    ...(schedule && { schedule: Object.freeze({ ...schedule }) }),
    ...(eventBinding && { eventBinding: Object.freeze({ ...eventBinding }) }),
  });
  Object.assign(req, { [ORIGIN]: origin });
  return origin;
}

/** Who sent the request, or undefined where no ingress step has looked yet. */
export function readTurnKind(req: Carrier): ChatTurnKind | undefined {
  return readChatTurnOrigin(req)?.kind;
}

/** Whether the turn is a message that its owner queued, and not one that an agent sent them. */
export function isOwnQueuedTurn(req: Carrier): boolean {
  const { kind, delivery } = readChatTurnOrigin(req) ?? {};
  return kind === 'queued' && delivery?.sessionRecipient !== true;
}

/** Whether the server's own trigger host sent the request, proven by its signed token. */
export function isTriggered(req: Carrier): boolean {
  return (readTurnKind(req) ?? 'user') !== 'user';
}

/**
 * What brought the event that started a turn, as the server named it: a subscription, a key,
 * Discord. Undefined for any other turn, and for one that goes on with work admitted before.
 */
export function readEventSource(req: Carrier): string | undefined {
  const { kind, delivery } = readChatTurnOrigin(req) ?? {};
  if (kind !== 'event' || !delivery) return undefined;
  const { agentTrigger, agentEvent } = delivery;
  const event = isRecord(agentTrigger) ? agentTrigger.event : agentEvent;
  const source = isRecord(event) ? event.source : undefined;
  return isRecord(source) && typeof source.type === 'string' ? source.type : undefined;
}

const EVENT_FIELDS = ['agentTrigger', 'agentEventDelivery'] as const;

function readInternalSource(event: unknown): boolean {
  return isRecord(event) && isRecord(event.source) && event.source.type === 'internal';
}

/**
 * Whether the trigger host only goes on with work that was admitted before: a message its user
 * queued, a session it started, or a subagent or background tool that finished. A schedule and
 * an event from outside start work of their own.
 */
export function isContinuation(req: Carrier): boolean {
  const origin = readChatTurnOrigin(req);
  if (origin?.kind === 'queued') return true;
  const { delivery } = origin ?? {};
  if (origin?.kind !== 'event' || !delivery) return false;
  if (delivery.agentCompletion != null || readInternalSource(delivery.agentEvent)) return true;
  return EVENT_FIELDS.some((field) => {
    const carrier = delivery[field];
    return isRecord(carrier) && readInternalSource(carrier.event);
  });
}

/**
 * Whether a Discord message began the work a turn reports, from what the trigger host kept of it.
 * An outside system names the type of its own event, but the server records the key or the
 * subscription that brought it as the trigger's subject. A Discord message has no subject.
 */
function beganInDiscord(report: unknown): boolean {
  const trigger = isRecord(report) ? report.trigger : undefined;
  if (!isRecord(trigger) || trigger.subject != null) return false;
  const delivery = isRecord(trigger.origin) ? trigger.origin.delivery : undefined;
  const event = isRecord(delivery) ? delivery.event : undefined;
  return isRecord(event) && event.type === DISCORD_ASK_EVENT;
}

/**
 * Whether the trigger host starts a run for a message its user sent in a channel, or goes on
 * with work that such a run sent to the background.
 */
export function isChannelMessage(req: Carrier): boolean {
  const { kind, delivery } = readChatTurnOrigin(req) ?? {};
  if (kind !== 'event') return false;
  const trigger = delivery?.agentTrigger;
  const reports = [delivery?.agentCompletion, delivery?.agentEventDelivery];
  if (reports.some(beganInDiscord)) return true;
  return (
    isRecord(trigger) &&
    isRecord(trigger.event) &&
    isRecord(trigger.event.source) &&
    trigger.event.source.type === DISCORD_EVENT_SOURCE
  );
}

/**
 * Whether the request's run belongs to a schedule: an occurrence, or a person's resume of one.
 * Undefined where no ingress step has looked yet.
 */
export function readScheduled(req: Carrier): boolean | undefined {
  const origin = readChatTurnOrigin(req);
  return origin && origin.schedule != null;
}

/** The schedule the request's run belongs to. */
export function readScheduleId(req: Carrier): string | undefined {
  return readChatTurnOrigin(req)?.schedule?.scheduleId;
}

/** Whether the owner started the request's occurrence by hand. */
export function isManualFire(req: Carrier): boolean {
  return readChatTurnOrigin(req)?.schedule?.manual === true;
}

/** Whether the request's run took no slot of its owner's concurrency limit. */
export function isConcurrencyExempt(req: Carrier): boolean {
  return readChatTurnOrigin(req)?.concurrencyExempt === true;
}

/** The event actor the request continues. Undefined for a turn of any other conversation. */
export function readEventBinding(req: Carrier): ChatTurnEventBinding | undefined {
  return readChatTurnOrigin(req)?.eventBinding;
}

export const CLIENT_ORIGIN_REFUSED = 'INVALID_ORIGIN';

/**
 * Refuses a chat body that names an `origin`. Nobody sends one: the browser has no such field,
 * and the trigger host is known by its token. Place it before anything the route saves.
 */
export function rejectClientOrigin(req: Request, res: Response, next: NextFunction): void {
  if (isRecord(req.body) && 'origin' in req.body) {
    res.status(400).json({ code: CLIENT_ORIGIN_REFUSED, error: 'origin is set by the server.' });
    return;
  }
  next();
}
