import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { ChatTurnSchedule } from '~/agents/chat/origin';
import type { Without } from '~/agents/authority/execution';
import {
  isTriggered,
  isManualFire,
  readScheduled,
  readChatTurnOrigin,
} from '../agents/chat/origin';

interface ScheduleTriggerRequest {
  _isAgentTrigger?: boolean;
  _isScheduledFire?: boolean;
  _isManualScheduledFire?: boolean;
  /** From the verified trigger or the run's own record: MCP servers the occurrence went without. */
  _scheduleSkippedServers?: string[];
  /** Every MCP server the occurrence's readiness check covered, skipped or not. */
  _scheduleCheckedServers?: string[];
  /** The skipped servers that need their owner to sign in. */
  _scheduleSignInServers?: string[];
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

/**
 * Reads the schedule identity carried by the trusted trigger host. The generic
 * trigger token is the trust boundary; ordinary chat requests cannot opt into
 * schedule bookkeeping or limiter exemptions by copying these body fields.
 */
export function readScheduleFireContext(
  req?: ScheduleTriggerRequest,
): ScheduleFireContext | undefined {
  if (req == null || !isTriggered(req)) {
    return undefined;
  }
  const trigger = record(req.body?.agentTrigger);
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
      typeof req.body?.newConversationId === 'string' &&
      req.body.newConversationId !== '' && { retryConversationId: req.body.newConversationId }),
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
 * Captures the verified trigger classification once, then projects the minimum
 * schedule fields expected by the existing generation lifecycle hooks.
 */
export function captureScheduleFireContext(
  req: ScheduleTriggerRequest,
): ScheduleFireContext | undefined {
  const context = readScheduleFireContext(req);
  req._isScheduledFire = context != null;
  req._isManualScheduledFire = context?.manual === true;
  req._scheduleSkippedServers = context?.skip;
  req._scheduleCheckedServers = context?.servers;
  req._scheduleSignInServers = context?.signIn;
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
  return readScheduled(req) ?? readScheduleFireContext(req) != null;
}

/** Automatic occurrences are bounded by schedule cadence and global capacity. */
export function exemptFromUserLimiter(req?: ScheduleTriggerRequest): boolean {
  const origin = readChatTurnOrigin(req);
  if (origin) return origin.concurrencyExempt === true;
  const scheduled = readScheduled(req);
  if (scheduled !== undefined) return scheduled && !isManualFire(req);
  const context = readScheduleFireContext(req);
  return context != null && !context.manual;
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

/**
 * Puts back, on a request that resumes a paused scheduled run, what its occurrence went
 * without. The resume rebuilds the run's tools, and is not a trigger: without this it would
 * load the servers the occurrence was started without.
 */
export function restoreSkippedMCPServers(
  req: ScheduleTriggerRequest,
  outcomes: ReadonlyArray<SkippedOutcome>,
): void {
  const { skip, servers, signIn } = skippedMCPServers(outcomes);
  req._scheduleSkippedServers = skip.length > 0 ? skip : undefined;
  req._scheduleCheckedServers = skip.length > 0 ? servers : undefined;
  req._scheduleSignInServers = signIn.length > 0 ? signIn : undefined;
}

function readServers(
  req: ScheduleTriggerRequest | undefined,
): Pick<ChatTurnSchedule, 'skippedServers' | 'checkedServers' | 'signInServers'> {
  return (
    readChatTurnOrigin(req)?.schedule ?? {
      skippedServers: req?._scheduleSkippedServers,
      checkedServers: req?._scheduleCheckedServers,
      signInServers: req?._scheduleSignInServers,
    }
  );
}

/**
 * What the request's occurrence went without, as its trigger or its run's record put it on
 * the request. The run host hands it to the grant execution, which the run's tools are
 * narrowed by; nothing else reads these fields.
 */
export function readSkippedMCPServers(
  req: ScheduleTriggerRequest | undefined,
): Without | undefined {
  const { skippedServers, checkedServers, signInServers } = readServers(req);
  if (!skippedServers?.length) return undefined;
  return {
    skip: [...skippedServers],
    servers: [...(checkedServers ?? [])],
    signIn: [...(signInServers ?? [])],
  };
}
