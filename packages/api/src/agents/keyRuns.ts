import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import {
  ResourceType,
  EModelEndpoint,
  PermissionBits,
  readScheduleMCPOutcomes,
} from 'librechat-data-provider';
import type {
  StoredResponseStatus,
  StoredResponseRecord,
  AgentKeyRunIdentity,
  AgentKeyRunMethods,
  AgentKeyRunEntry,
  ChannelRunStorage,
  AgentKeyRunEnd,
  ResponseOwner,
  KeySpend,
} from '@librechat/data-schemas';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { NextFunction } from 'express';
import type { Settle, SettleStatus, SubjectAdapter } from './authority/subject';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ResponseStatus } from './responses/types';
import type { DeliveryRuns } from './events/outcome';
import type { JobSource } from './events/subject';
import type { LostWorkEnder } from './presence';
import {
  getSourceKey,
  restoreExecutionContext,
  createTriggerExecutionContext,
} from './authority/context';
import { getBackgroundResponseWorkerRecord } from './responses/worker';
import { loadRunAudience, withOwnAccessCheck } from './ownAccess';
import { responseProcessId } from './responses/scope';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getMCPLoad } from './authority/readiness';
import { readResumeJob } from '~/schedules/resume';
import { isTriggered } from '~/agents/chat/origin';

type TriggerRequest = Parameters<typeof createTriggerExecutionContext>[0];

/** A request that may be a run an API key started. */
export type KeyRunRequest = TriggerRequest & {
  method?: string;
  apiKeyId?: string;
  config?: { endpoints?: { [EModelEndpoint.agents]?: Pick<TAgentsEndpoint, 'remoteApi'> } };
};

/** Kept when no retention is configured. */
export const DEFAULT_KEY_RUN_RETENTION_DAYS = 90;

const DAY_MS = 86_400_000;
const ENDED_RESPONSES: StoredResponseStatus[] = ['completed', 'failed', 'incomplete', 'cancelled'];
/** A reason a run failed, kept only when it is a stable code rather than free text. */
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** What the run's response says of it: a request a run refused answers with an error status. */
type Reply = { statusCode: number } | undefined;

interface KeyRun {
  request: KeyRunRequest;
  reply: Reply;
  keyId: string;
  user: string;
  startedAt: Date;
  /** The tokens the run's spend records counted, shared with the request context. */
  spend: KeySpend;
}

/** Each request that is a key's run, from the route that admitted it. */
const runs = new WeakMap<object, KeyRun>();

/** The turn of its event run each resumed request is, as its resume recorded it. */
const turns = new WeakMap<object, number>();

/**
 * The API key whose run a request is: the key it authenticated with, an integration's key
 * included; the key a background worker's record was created with; or the key that started
 * a trigger delivery. Unlike the key a grant is read for, every key is named here.
 */
export function getRunKeyId(req: KeyRunRequest): string | undefined {
  if (req.apiKeyId) return req.apiKeyId;
  const worker = getBackgroundResponseWorkerRecord(req)?.sourceKeyId;
  if (worker) return worker;
  if (!isTriggered(req)) return;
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
export function keyRunContext(req: KeyRunRequest, res: Reply, next: NextFunction): void {
  const keyId = getRunKeyId(req);
  if (!keyId) {
    next();
    return;
  }
  enter(req, res, keyId, next);
}

function enter(req: KeyRunRequest, reply: Reply, keyId: string, next: NextFunction): void {
  const spend: KeySpend = { inputTokens: 0, outputTokens: 0 };
  runs.set(req, { request: req, reply, keyId, user: req.user.id, startedAt: new Date(), spend });
  tenantStorage.run({ ...tenantStorage.getStore(), keyId, keySpend: spend }, () => next());
}

/**
 * Marks a resumed turn of an API key's event run, read from the paused job it resumes: the
 * owner's approval arrives on their own session, which names no key. The job is read once,
 * for this and for the resume host. Place it on the resume route, after authentication.
 */
export function createKeyRunResume(
  jobs: Pick<GenerationJobManagerClass, 'getJob'>,
): (req: KeyRunRequest, res: Reply, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    const conversationId: unknown = req.body?.conversationId;
    if (typeof conversationId !== 'string' || !conversationId || conversationId === 'new') {
      next();
      return;
    }
    let keyId: string | undefined;
    try {
      const job = await readResumeJob(req, conversationId, jobs);
      keyId = getSourceKey(restoreExecutionContext(req, job?.metadata));
    } catch {
      // The resume host reads the same job and refuses what cannot be resumed.
    }
    if (!keyId) {
      next();
      return;
    }
    enter(req, res, keyId, next);
  };
}

export interface OwnAccessContextDeps
  extends Pick<ChannelRunStorage, 'allowOwnAccess' | 'findAudience'> {
  /** What a person can see, without what was given to them alone when `shared` is set. */
  findAccessibleResources: (params: {
    userId: string;
    role?: string | null;
    resourceType: ResourceType;
    requiredPermissions: number;
    shared?: true;
  }) => Promise<Array<{ toString(): string }>>;
}

/** The stored MCP servers a person has together with others: through a group, a role or everybody. */
export async function findSharedServers(
  { id: userId, role }: { id: string; role?: string | null },
  { findAccessibleResources }: Pick<OwnAccessContextDeps, 'findAccessibleResources'>,
): Promise<ReadonlySet<string>> {
  const servers = await findAccessibleResources({
    userId,
    role,
    resourceType: ResourceType.MCPSERVER,
    requiredPermissions: PermissionBits.VIEW,
    shared: true,
  });
  return new Set(servers.map(String));
}

/**
 * Lets a run of an API key use its person's own access only where the channel run it belongs to
 * allows it, and tells it who can read its answer. Place it after the middleware above that marks
 * the run, on every route that runs an agent.
 */
export function createOwnAccessContext(deps: OwnAccessContextDeps) {
  return (req: KeyRunRequest, _res: Reply, next: NextFunction): void => {
    const apiKeyId = runs.get(req)?.keyId;
    if (!apiKeyId) {
      next();
      return;
    }
    const key = { apiKeyId, userId: req.user.id, tenantId: req.user.tenantId || '_' };
    withOwnAccessCheck(
      {
        allow: () => deps.allowOwnAccess(key, Date.now()),
        findAudience: () => deps.findAudience(key),
        findSharedServers: () => findSharedServers(req.user, deps),
      },
      () => {
        // A request that only reads runs no agent.
        if (req.method === 'GET') return next();
        // Whoever needs a failed answer throws; everything else goes on without it.
        void loadRunAudience()
          .catch(() => undefined)
          .then(() => next());
      },
    );
  };
}

/** How the run's turn ended, as the run host sees it. */
export interface KeyRunOutcome {
  paused: boolean;
  /** Read before settlement, which aborts the run's controller as it cleans up. */
  aborted: boolean;
  error: unknown;
  /** How the stored reply ended, which someone other than the run may have decided. */
  status?: ResponseStatus;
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
  /** Where a resumed turn that reports no outcome left its generation. */
  jobs?: JobSource;
  /** This process's presence id, so that a run it dies with can be ended. */
  processId?: () => Promise<string | undefined>;
  /** Where the delivery that started an event run reports how the run went. */
  deliveries?: Pick<DeliveryRuns, 'record' | 'resume'>;
}

export interface KeyRunRecorder {
  /** The record of an API run, or nothing for a request no key started. */
  open(
    req: object,
    run: { runId: string; agentId?: string; entry: AgentKeyRunEntry; background: boolean },
  ): KeyRunRecord | undefined;
  /** Records how a turn of a key's event run ended, for the first-turn and resume settlers. */
  readonly subject: Pick<SubjectAdapter, 'claims' | 'settle' | 'close' | 'resumed'>;
}

function reasonOf(error: unknown): string {
  if (error != null && typeof error === 'object' && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string' && CODE.test(code)) return code;
    // A run refused because an MCP server it needs did not load settles with the readiness
    // error's text, which begins with its code.
    if (typeof code === 'string' && readScheduleMCPOutcomes(code).length > 0)
      return code.slice(0, code.indexOf(':'));
  }
  return 'run_failed';
}

function stateOf(
  { paused, aborted, error, status }: KeyRunOutcome,
  reply: Reply,
): Pick<AgentKeyRunEnd, 'state' | 'reason'> {
  if (paused) return { state: 'paused' };
  // A stored reply that failed stands, even where the run's own signal aborted.
  if (status === 'failed') return { state: 'failed', reason: reasonOf(error) };
  if (aborted || status === 'cancelled') return { state: 'cancelled' };
  if (error != null) return { state: 'failed', reason: reasonOf(error) };
  // A request the run refused, such as a conversation it may not continue, answers with an
  // error rather than throwing.
  if (reply != null && reply.statusCode >= 400) return { state: 'failed', reason: 'rejected' };
  return { state: 'succeeded' };
}

const SETTLED: Record<SettleStatus, Pick<AgentKeyRunEnd, 'state' | 'reason'> | undefined> = {
  success: { state: 'succeeded' },
  error: { state: 'failed' },
  interrupted: { state: 'cancelled' },
  requires_action: { state: 'paused' },
  skipped_balance: { state: 'failed', reason: 'insufficient_quota' },
};

/** How a resumed turn that reported no outcome left its generation: paused, failed or stopped. */
const LEFT: Readonly<Record<string, SettleStatus>> = {
  requires_action: 'requires_action',
  error: 'error',
  aborted: 'interrupted',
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
    // The MCP servers this turn went without, or was refused for, as its check found them.
    const mcp = getMCPLoad(run.request);
    try {
      await deps.endAgentKeyRun(
        identity,
        { ...ended, inputTokens, outputTokens, ...(mcp?.length ? { mcp } : {}) },
        expiresAt(run),
      );
    } catch (error) {
      logger.error('[agents] could not record how a key run ended', getSafeErrorMetadata(error));
    }
  };

  async function settle({
    request,
    executionContext,
    status,
    error,
    conversationId,
    jobCreatedAt,
    onlyStarted,
  }: Settle): Promise<boolean> {
    const run = request ? runs.get(request) : undefined;
    const source = executionContext?.source;
    const ended = SETTLED[status];
    if (source?.type !== 'trigger' || !source.delivery || !ended) return true;
    const reason =
      ended.reason ?? (ended.state === 'failed' ? reasonOf({ code: error }) : undefined);
    // The trigger queue's key for the delivery, which a retry and a resume keep. Two
    // deliveries of one event, to two agents or from two keys, have their own.
    const key = source.delivery.key;
    await Promise.all([
      key != null &&
        deps.deliveries?.record({
          deliveryKey: key,
          status: ended.state,
          ...(reason ? { reason } : {}),
          ...(conversationId ? { conversationId } : {}),
          ...(jobCreatedAt != null && { generationCreatedAt: jobCreatedAt }),
          ...(onlyStarted && { onlyStarted: true }),
          turn: (request && turns.get(request)) ?? 0,
          // What this turn's tool load went without; a turn that knows clears an earlier list.
          ...(request != null && { mcp: getMCPLoad(request) ?? [] }),
        }),
      run != null &&
        end(
          run,
          {
            runId: key ?? source.delivery.event.id,
            keyId: run.keyId,
            user: run.user,
            ...(executionContext?.agentId ? { agentId: executionContext.agentId } : {}),
            entry: 'events',
            background: false,
            startedAt: run.startedAt,
          },
          { state: ended.state, ...(reason ? { reason } : {}), endedAt: new Date() },
        ),
    ]);
    return true;
  }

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
            const worker = getBackgroundResponseWorkerRecord(req);
            /* Like its response, a channel's run names no process: it ends as it always did. */
            const processId = worker
              ? await responseProcessId(worker, deps.processId)
              : await deps.processId?.();
            await deps.startAgentKeyRun(
              { ...identity, ...(processId && { processId }) },
              expiresAt(run),
            );
          } catch (error) {
            logger.error('[agents] could not record a key run', getSafeErrorMetadata(error));
          }
        },
        end: (outcome) =>
          end(run, identity, { ...stateOf(outcome, run.reply), endedAt: new Date() }),
      };
    },
    subject: {
      claims: ({ executionContext }) => {
        const source = executionContext?.source;
        return source?.type === 'trigger' && source.subject?.kind === 'key';
      },
      // Always true: the chat route stops a paused turn when a subject could not record it,
      // and a run's record is not a reason to stop the run.
      settle,
      async close(run) {
        const { conversationId, jobCreatedAt } = run;
        if (!conversationId || jobCreatedAt == null) return true;
        try {
          const job = await deps.jobs?.getJobStore()?.getJob(conversationId);
          // Gone, or another generation's: nothing here knows how it went. Still running, it
          // was handed on; complete, its turn said how it ended.
          const status =
            job != null && job.createdAt === jobCreatedAt ? LEFT[job.status] : undefined;
          return status == null ? true : await settle({ ...run, status });
        } catch (error) {
          logger.error(
            '[agents] could not read how a resumed key run ended',
            getSafeErrorMetadata(error),
          );
          return true;
        }
      },
      async resumed(run) {
        const { executionContext } = run;
        const source = executionContext?.source;
        const key = source?.type === 'trigger' ? source.delivery?.key : undefined;
        if (key == null || deps.deliveries == null) return;
        const turn = await deps.deliveries.resume(key);
        if (turn != null && run.request != null) turns.set(run.request, turn);
      },
    },
  };
}

const LOST_PAGE = 100;

export interface LostKeyRunDependencies {
  listProcessKeyRuns: AgentKeyRunMethods['listProcessKeyRuns'];
  closeProcessKeyRun: AgentKeyRunMethods['closeProcessKeyRun'];
  /** The stored response of a background run, which shares its run's id. */
  readResponse: (
    owner: ResponseOwner,
    responseId: string,
  ) => Promise<Pick<StoredResponseRecord, 'status' | 'resume'> | null>;
  isProcessGone: (processId: string) => Promise<boolean>;
  onError: (error: unknown) => void;
}

/** How a run ended whose process is gone: as its stored response says, else it was lost. */
function lostEnd(status?: StoredResponseStatus): Pick<AgentKeyRunEnd, 'state' | 'reason'> {
  if (status === 'completed' || status === 'incomplete') return { state: 'succeeded' };
  if (status === 'cancelled') return { state: 'cancelled' };
  return { state: 'failed', reason: 'run_process_lost' };
}

/** Ends the records of the runs a gone process was executing, after their responses. */
export function createLostKeyRunEnder(deps: LostKeyRunDependencies): LostWorkEnder {
  return async (processId) => {
    let left = false;
    let after: string | undefined;
    for (;;) {
      const page = await runAsSystem(() => deps.listProcessKeyRuns(processId, after, LOST_PAGE));
      /* Asked after the read: a server that is back renewed its record before naming new runs. */
      if (page.length > 0 && !(await deps.isProcessGone(processId))) return true;
      for (const run of page) {
        await tenantStorage.run({ tenantId: run.tenantId, userId: run.user }, async () => {
          try {
            const owner = { userId: run.user, tenantId: run.tenantId };
            const response =
              run.entry === 'responses' ? await deps.readResponse(owner, run.runId) : null;
            const open = response != null && !ENDED_RESPONSES.includes(response.status);
            /* A pause waits for its owner; the server can die before it wrote that here. */
            const paused = response?.status === 'requires_action' && !response.resume;
            /* Any other open response ends first, whoever ends it. */
            if (open && !paused) {
              left = true;
              return;
            }
            const end = paused ? { state: 'paused' as const } : lostEnd(response?.status);
            await deps.closeProcessKeyRun(run.id, processId, { ...end, endedAt: new Date() });
          } catch (error) {
            left = true;
            deps.onError(error);
          }
        });
      }
      if (page.length < LOST_PAGE) return left;
      after = page[page.length - 1].id;
    }
  };
}
