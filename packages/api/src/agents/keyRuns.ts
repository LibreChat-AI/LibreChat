import { EModelEndpoint } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type {
  AgentKeyRunIdentity,
  AgentKeyRunEntry,
  AgentKeyRunEnd,
  KeySpend,
} from '@librechat/data-schemas';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { NextFunction } from 'express';
import type { Settle, SettleStatus, SubjectAdapter } from './authority/subject';
import { createTriggerExecutionContext, getSourceKey } from './authority/context';
import { getBackgroundResponseWorkerRecord } from './responses/worker';
import { getSafeErrorMetadata } from '~/utils/errors';

type TriggerRequest = Parameters<typeof createTriggerExecutionContext>[0];

/** A request that may be a run an API key started. */
export type KeyRunRequest = TriggerRequest & {
  apiKeyId?: string;
  config?: { endpoints?: { [EModelEndpoint.agents]?: Pick<TAgentsEndpoint, 'remoteApi'> } };
};

/** Kept when no retention is configured. */
export const DEFAULT_KEY_RUN_RETENTION_DAYS = 90;

const DAY_MS = 86_400_000;
/** A reason a run failed, kept only when it is a stable code rather than free text. */
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

interface KeyRun {
  request: KeyRunRequest;
  keyId: string;
  user: string;
  startedAt: Date;
  /** The tokens the run's spend records counted, shared with the request context. */
  spend: KeySpend;
}

/** Each request that is a key's run, from the route that admitted it. */
const runs = new WeakMap<object, KeyRun>();

/**
 * The API key whose run a request is: the key it authenticated with, an integration's key
 * included; the key a background worker's record was created with; or the key that started
 * a trigger delivery. Unlike the key a grant is read for, every key is named here.
 */
export function getRunKeyId(req: KeyRunRequest): string | undefined {
  if (req.apiKeyId) return req.apiKeyId;
  const worker = getBackgroundResponseWorkerRecord(req)?.sourceKeyId;
  if (worker) return worker;
  if (req._isAgentTrigger !== true) return;
  try {
    return getSourceKey(createTriggerExecutionContext(req));
  } catch {
    // A trigger whose context cannot be read is refused where the run reads it.
    return;
  }
}

/**
 * Marks a request that is an API key's run. Every spend record the run writes, however deep
 * in the run, names the key and adds to the run's token totals, and the run's record can be
 * written from the request alone. Place it after authentication.
 */
export function keyRunContext(req: KeyRunRequest, _res: unknown, next: NextFunction): void {
  const keyId = getRunKeyId(req);
  if (!keyId) {
    next();
    return;
  }
  const spend: KeySpend = { inputTokens: 0, outputTokens: 0 };
  runs.set(req, { request: req, keyId, user: req.user.id, startedAt: new Date(), spend });
  tenantStorage.run({ ...tenantStorage.getStore(), keyId, keySpend: spend }, () => next());
}

/** How the run's turn ended, as the run host sees it. */
export interface KeyRunOutcome {
  paused: boolean;
  aborted: boolean;
  error: unknown;
}

/** The record of one key's run, opened by the request that runs it. */
export interface KeyRunRecord {
  /** Records the run as running. Never throws. */
  start(): Promise<void>;
  /** Records how the turn ended and the tokens it spent. Never throws. */
  end(outcome: KeyRunOutcome): Promise<void>;
}

export interface KeyRunRecorderDeps {
  startAgentKeyRun: (run: AgentKeyRunIdentity, expiresAt: Date) => Promise<void>;
  endAgentKeyRun: (run: AgentKeyRunIdentity, end: AgentKeyRunEnd, expiresAt: Date) => Promise<void>;
}

export interface KeyRunRecorder {
  /** The record of an API run, or nothing for a request no key started. */
  open(
    req: object,
    run: { runId: string; agentId?: string; entry: AgentKeyRunEntry; background: boolean },
  ): KeyRunRecord | undefined;
  /** Records how a turn of a key's event run ended, for the trigger run settler. */
  readonly subject: Pick<SubjectAdapter, 'claims' | 'settle'>;
}

function reasonOf(error: unknown): string {
  if (error != null && typeof error === 'object' && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string' && CODE.test(code)) return code;
  }
  return 'run_failed';
}

function stateOf({
  paused,
  aborted,
  error,
}: KeyRunOutcome): Pick<AgentKeyRunEnd, 'state' | 'reason'> {
  if (paused) return { state: 'paused' };
  if (aborted) return { state: 'cancelled' };
  if (error != null) return { state: 'failed', reason: reasonOf(error) };
  return { state: 'succeeded' };
}

const SETTLED: Record<SettleStatus, Pick<AgentKeyRunEnd, 'state' | 'reason'> | undefined> = {
  success: { state: 'succeeded' },
  error: { state: 'failed' },
  interrupted: { state: 'cancelled' },
  requires_action: { state: 'paused' },
  skipped_balance: { state: 'failed', reason: 'insufficient_quota' },
};

function expiresAt(run: KeyRun): Date {
  const days =
    run.request.config?.endpoints?.[EModelEndpoint.agents]?.remoteApi?.runRecords?.retentionDays ??
    DEFAULT_KEY_RUN_RETENTION_DAYS;
  return new Date(Date.now() + days * DAY_MS);
}

/**
 * Writes one record per run an API key starts, on whichever replica runs it. A record is
 * diagnostic: a write that fails is logged and never fails or delays the run past its own
 * write.
 */
export function createKeyRunRecorder(deps: KeyRunRecorderDeps): KeyRunRecorder {
  const end = async (run: KeyRun, identity: AgentKeyRunIdentity, ended: AgentKeyRunEnd) => {
    // The tally is this request's: a resumed or retried turn adds its own to the record.
    const { inputTokens, outputTokens } = run.spend;
    run.spend.inputTokens = 0;
    run.spend.outputTokens = 0;
    try {
      await deps.endAgentKeyRun(identity, { ...ended, inputTokens, outputTokens }, expiresAt(run));
    } catch (error) {
      logger.error('[agents] could not record how a key run ended', getSafeErrorMetadata(error));
    }
  };

  return {
    open(req, { runId, agentId, entry, background }) {
      const run = runs.get(req);
      if (!run) return;
      const identity: AgentKeyRunIdentity = {
        runId,
        keyId: run.keyId,
        user: run.user,
        ...(agentId ? { agentId } : {}),
        entry,
        background,
        startedAt: run.startedAt,
      };
      return {
        async start() {
          try {
            await deps.startAgentKeyRun(identity, expiresAt(run));
          } catch (error) {
            logger.error('[agents] could not record a key run', getSafeErrorMetadata(error));
          }
        },
        end: (outcome) => end(run, identity, { ...stateOf(outcome), endedAt: new Date() }),
      };
    },
    subject: {
      claims: ({ executionContext }) => {
        const source = executionContext?.source;
        return source?.type === 'trigger' && source.subject?.kind === 'key';
      },
      // Always true: the chat route stops a paused turn when a subject could not record it,
      // and a run's record is not a reason to stop the run.
      async settle({ request, executionContext, status, error }: Settle) {
        const run = request ? runs.get(request) : undefined;
        const source = executionContext?.source;
        const ended = SETTLED[status];
        if (!run || source?.type !== 'trigger' || !source.delivery || !ended) return true;
        const reason =
          ended.reason ?? (ended.state === 'failed' ? reasonOf({ code: error }) : undefined);
        await end(
          run,
          {
            runId: source.delivery.event.id,
            keyId: run.keyId,
            user: run.user,
            ...(executionContext?.agentId ? { agentId: executionContext.agentId } : {}),
            entry: 'events',
            background: false,
            startedAt: run.startedAt,
          },
          { state: ended.state, ...(reason ? { reason } : {}), endedAt: new Date() },
        );
        return true;
      },
    },
  };
}
