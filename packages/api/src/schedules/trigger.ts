import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { ChatTurnSchedule } from '~/agents/chat/origin';
import type { Without } from '~/agents/authority/execution';
import {
  isTriggered,
  readScheduled,
  readChatTurnOrigin,
  isConcurrencyExempt,
  captureChatTurnOrigin,
} from '../agents/chat/origin';

interface ScheduleTriggerRequest {
  body?: Record<string, unknown>;
}

interface TriggerRecord {
  [key: string]: unknown;
}

export interface ScheduleFireContext {
  scheduleId: string;
  scheduledFor: string;
  manual: boolean;
  configRevision?: number;
  workspaceDefaults?: true;
  retryConversationId?: string;
  /** MCP servers that were not ready when the occurrence fired: the run loads no tool of theirs. */
  skip?: string[];
  /** Every MCP server the readiness check covered: what a tool key is resolved against. */
  servers?: string[];
  /** The skipped servers that need their owner to sign in, which the model is told about. */
  signIn?: string[];
}

/** Absent, or a list of names. */
function names(value: unknown): value is string[] | null | undefined {
  return value == null || (Array.isArray(value) && value.every((name) => typeof name === 'string'));
}

function record(value: unknown): TriggerRecord | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as TriggerRecord)
    : undefined;
}

/** Reads an occurrence from the body of a request whose trigger token was verified. */
function parseFire(body: ScheduleTriggerRequest['body']): ScheduleFireContext | undefined {
  const trigger = record(body?.agentTrigger);
  const event = record(trigger?.event);
  const source = record(event?.source);
  const metadata = record(trigger?.metadata);
  if (
    trigger?.version !== 1 ||
    event?.type !== 'schedule.occurrence' ||
    source?.type !== 'schedule' ||
    typeof source.id !== 'string' ||
    source.id.trim().length === 0 ||
    typeof event.occurredAt !== 'number' ||
    !Number.isSafeInteger(event.occurredAt) ||
    event.occurredAt < 0 ||
    event.occurredAt > 8_640_000_000_000_000
  ) {
    return undefined;
  }
  if (metadata?.manual != null && typeof metadata.manual !== 'boolean') {
    return undefined;
  }
  if (
    metadata?.configRevision != null &&
    (typeof metadata.configRevision !== 'number' ||
      !Number.isSafeInteger(metadata.configRevision) ||
      metadata.configRevision < 0)
  ) {
    return undefined;
  }
  const skip = metadata?.skip;
  const servers = metadata?.servers;
  const signIn = metadata?.signIn;
  if (!names(skip) || !names(servers) || !names(signIn)) {
    return undefined;
  }
  return {
    scheduleId: source.id,
    scheduledFor: new Date(event.occurredAt).toISOString(),
    manual: metadata?.manual === true,
    ...(trigger.scheduleRetry === true &&
      typeof body?.newConversationId === 'string' &&
      body.newConversationId !== '' && { retryConversationId: body.newConversationId }),
    ...(metadata?.workspaceDefaults === true && { workspaceDefaults: true as const }),
    ...(typeof metadata?.configRevision === 'number' && {
      configRevision: metadata.configRevision,
    }),
    ...(skip != null &&
      skip.length > 0 && {
        skip,
        ...(servers != null && { servers }),
        ...(signIn != null && { signIn }),
      }),
  };
}

/**
 * Reads the schedule identity carried by the trusted trigger host. The generic
 * trigger token is the trust boundary; ordinary chat requests cannot opt into
 * schedule bookkeeping or limiter exemptions by copying these body fields.
 */
export function readScheduleFireContext(
  req?: ScheduleTriggerRequest,
): ScheduleFireContext | undefined {
  return isTriggered(req) ? parseFire(req?.body) : undefined;
}

function toTurnSchedule(context: ScheduleFireContext): ChatTurnSchedule {
  const { skip, servers, signIn, ...occurrence } = context;
  return {
    ...occurrence,
    ...(servers && { checkedServers: servers }),
    ...(skip && { skippedServers: skip }),
    ...(signIn && { signInServers: signIn }),
  };
}

/**
 * Puts on a request who sent it, once: `triggered` is the result of checking its token. Then
 * projects the minimum schedule fields expected by the existing generation lifecycle hooks.
 */
export function captureTurnOrigin(
  req: ScheduleTriggerRequest,
  triggered: boolean,
): ScheduleFireContext | undefined {
  const context = triggered ? parseFire(req.body) : undefined;
  captureChatTurnOrigin(req, {
    triggered,
    body: req.body,
    ...(context && { schedule: toTurnSchedule(context) }),
  });
  if (context != null && req.body != null) {
    req.body.scheduleId = context.scheduleId;
    req.body.scheduledFor = context.scheduledFor;
    if (context.configRevision == null) {
      delete req.body.scheduleConfigRevision;
    } else {
      req.body.scheduleConfigRevision = context.configRevision;
    }
  }
  return context;
}

export function isScheduleFireRequest(req?: ScheduleTriggerRequest): boolean {
  return readScheduled(req) === true;
}

/** Automatic occurrences are bounded by schedule cadence and global capacity. */
export function exemptFromUserLimiter(req?: ScheduleTriggerRequest): boolean {
  return isConcurrencyExempt(req);
}

/** Acquire/release sites share this exact predicate to keep counters balanced. */
export function exemptFromConcurrencyLimiter(req?: ScheduleTriggerRequest): boolean {
  return exemptFromUserLimiter(req);
}

type SkippedOutcome = Pick<ScheduleMCPOutcome, 'server' | 'skipped' | 'status'>;

/**
 * The servers an occurrence's readiness check left out, those of them that need their owner to
 * sign in, and all the servers it covered, from its outcomes. They travel with the occurrence:
 * in its trigger when it fires, and on its run row, which a resumed run reads them back from.
 */
export function skippedMCPServers(
  outcomes: ReadonlyArray<SkippedOutcome>,
): Required<Pick<ScheduleFireContext, 'skip' | 'servers' | 'signIn'>> {
  const skipped = outcomes.filter((item) => item.skipped === true);
  const skip = [...new Set(skipped.map((o) => o.server))];
  const signIn = skipped.filter((o) => o.status === 'mcp_reauth_required').map((o) => o.server);
  return {
    skip,
    servers: skip.length > 0 ? [...new Set(outcomes.map((o) => o.server))] : [],
    signIn: [...new Set(signIn)],
  };
}

/** What a run goes without, read back from the outcomes its occurrence's row keeps. */
export function toWithout(outcomes: ReadonlyArray<SkippedOutcome>): Without | undefined {
  const without = skippedMCPServers(outcomes);
  return without.skip.length > 0 ? without : undefined;
}

/**
 * What the request's occurrence goes without, as its trigger says. The run host hands it to
 * the grant execution, which the run's tools are narrowed by; nothing else reads it.
 */
export function readSkippedMCPServers(
  req: ScheduleTriggerRequest | undefined,
): Without | undefined {
  const { skippedServers, checkedServers, signInServers } = readChatTurnOrigin(req)?.schedule ?? {};
  if (!skippedServers?.length) return undefined;
  return {
    skip: [...skippedServers],
    servers: [...(checkedServers ?? [])],
    signIn: [...(signInServers ?? [])],
  };
}
