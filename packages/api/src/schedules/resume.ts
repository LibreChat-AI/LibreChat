import { randomUUID } from 'node:crypto';
import { fixedOccurrenceToken } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type {
  RecordScheduleOutcomeInput,
  ScheduleExecutionMethods,
  ScheduleResumeOptions,
} from './contracts';
import type { FixedResumeOutcome, SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { GenerationJob } from '~/types/stream';
import type { ServerRequest } from '~/types/http';
import { logGenerationResumeFailure } from '~/stream/admission';
import { createFixedPauseReferences } from './reference';
import { persistFixedOccurrence } from './occurrence';
import { isPrivateScheduleStream } from './private';

export const FIXED_APPROVAL_HEADER = 'x-librechat-fixed-approval-token' as const;

type Target = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createFixedPauseReferences>['resolve']>>
>['target'];
const targets = new WeakMap<Request, Target>();

export function readFixedApproval(req: Request): Target | undefined {
  return targets.get(req);
}

export function createFixedApprovalResolver(deps: {
  getKey: () => string | undefined;
  canAccess: (target: Target) => Promise<boolean>;
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>;
  jobs: Pick<GenerationJobManagerClass, 'getJobStore' | 'getJob'>;
}): (req: Request, res: Response) => Promise<GenerationJob | null> {
  return async (req, res) => {
    const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
    const user = (req as ServerRequest).user;
    const reference = req.headers[FIXED_APPROVAL_HEADER];
    const key = deps.getKey();
    if (
      typeof reference === 'string' &&
      key &&
      user?.id &&
      typeof conversationId === 'string' &&
      typeof actionId === 'string' &&
      Number.isSafeInteger(generationCreatedAt)
    ) {
      const references = createFixedPauseReferences({
        key,
        registry: deps.registry,
        store: deps.jobs.getJobStore(),
      });
      const resolved = await references.resolve(
        'approval',
        { userId: user.id, tenantId: user.tenantId, conversationId },
        reference,
      );
      if (
        resolved?.target.pause.actionId === actionId &&
        resolved.target.pause.createdAt === generationCreatedAt &&
        (await deps.canAccess(resolved.target))
      ) {
        const job = await deps.jobs.getJob(resolved.target.pause.streamId);
        if (matchesFixedApproval(job, resolved.target)) {
          targets.set(req, resolved.target);
          return job;
        }
      }
    }
    res.status(409).json({ code: 'FIXED_RESUME_TARGET_CHANGED' });
    return null;
  };
}

export function matchesFixedApprovalRequest(req: Request, target: Target): boolean {
  const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
  const { pause } = target;
  const user = (req as ServerRequest).user;
  return (
    user?.id === pause.userId &&
    user.tenantId === pause.tenantId &&
    conversationId === pause.conversationId &&
    actionId === pause.actionId &&
    generationCreatedAt === pause.createdAt
  );
}

export function matchesFixedApproval(
  job: GenerationJob | null | undefined,
  target: Target,
): job is GenerationJob {
  const { pause, expiresAt } = target;
  return (
    job?.streamId === pause.streamId &&
    job.createdAt === pause.createdAt &&
    job.status === 'requires_action' &&
    job.metadata.userId === pause.userId &&
    job.metadata.tenantId === pause.tenantId &&
    job.metadata.conversationId === pause.conversationId &&
    job.metadata.endpoint === 'agents' &&
    Boolean(job.metadata.agent_id) &&
    job.metadata.scheduleId === pause.scheduleId &&
    job.metadata.scheduledFor === pause.scheduledFor.toISOString() &&
    job.metadata.fixedScheduleToken === fixedOccurrenceToken(pause) &&
    job.metadata.checkpointNamespace === pause.checkpointNamespace &&
    job.metadata.providerExecutionId === pause.providerExecutionId &&
    job.metadata.providerExecutionStartedId === pause.providerExecutionId &&
    job.metadata.providerDrained === true &&
    job.metadata.terminalPersistencePending === false &&
    job.metadata.pendingAction?.actionId === pause.actionId &&
    job.metadata.pendingAction.streamId === pause.streamId &&
    job.metadata.pendingAction.conversationId === pause.conversationId &&
    job.metadata.pendingAction.threadId === target.checkpoint.threadId &&
    job.metadata.pendingAction.expiresAt === expiresAt &&
    expiresAt != null &&
    expiresAt > Date.now()
  );
}

type ResumeOutcome = FixedResumeOutcome;
const targetChanged = { code: 'FIXED_RESUME_TARGET_CHANGED' } as const;
export const GENERIC_RESUME_ERROR = 'Resume failed';

interface ResumeAdmission {
  streamId: string;
  getJob: () => Promise<GenerationJob | undefined> | undefined;
  rejectTarget: (job: GenerationJob | undefined) => typeof targetChanged | undefined;
  inactive: { code: 'SCHEDULE_NO_LONGER_ACTIVE' } | undefined;
  readOptions: NonNullable<Parameters<GenerationJobManagerClass['getResumeState']>[2]>;
  rejectMissingState: (state: unknown) => typeof targetChanged | undefined;
  publicSchedule: (scheduleId?: string) => boolean;
  acknowledgement: { streamId?: string; conversationId: string; status: 'resuming' };
  start: (job: GenerationJob, provider: string, userId: string) => ResumeExecution;
}

type ClaimOptions = ScheduleResumeOptions;
type ReleaseArgs = [fixed?: NonNullable<ClaimOptions['fixed']>];
type ProviderArgs = [provider?: string];
type CompleteArgs = [
  options?: NonNullable<Parameters<GenerationJobManagerClass['completeJob']>[3]>,
];
interface ResumeExecution {
  claimOptions: (options: ClaimOptions) => ClaimOptions;
  releaseArgs: ReleaseArgs;
  canRollback: (job: GenerationJob | null | undefined) => boolean;
  previousProvider: ProviderArgs;
  provider: ProviderArgs;
  completeOptions: CompleteArgs;
  errorMessage: (message: string) => string;
  ownsClaim: (job: GenerationJob | null | undefined) => boolean;
  beginFixed: () => Promise<void> | undefined;
  beginPublic: () => Promise<void> | undefined;
  assertPublicStaleFence: () => void;
  fixedProvider: string | undefined;
  canFinalizeAfterReadFailure: boolean;
  canFinalize: (job: SerializableJobData | null) => boolean;
  stage: (outcome: ResumeOutcome | undefined) => void;
  settle: (outcome: ResumeOutcome, legacy?: () => Promise<unknown>) => Promise<unknown> | undefined;
  drain: () => Promise<void>;
  save: <T>(save: () => Promise<T>) => Promise<T>;
}

type Jobs = Pick<GenerationJobManagerClass, 'getJob' | 'beginProviderExecution'> &
  Partial<Pick<GenerationJobManagerClass, 'markProviderExecutionDrained'>>;

/** Owns only the private approval policy; the controller still sequences the shared resume. */
export function createScheduleResume(
  req: Request,
  conversationId: string,
  jobs: Jobs,
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  onDrainError: (error: unknown) => void,
): ResumeAdmission {
  const fixed = readFixedApproval(req);
  const streamId = fixed?.pause.streamId ?? conversationId;
  return {
    streamId,
    getJob: () => (!fixed && isPrivateScheduleStream(streamId) ? undefined : jobs.getJob(streamId)),
    rejectTarget: (job) =>
      fixed &&
      (!matchesFixedApproval(job, fixed) ||
        !matchesFixedApprovalRequest(req, fixed) ||
        (req as Request & { _agentEventBindingParentConversationId?: string })
          ._agentEventBindingParentConversationId != null)
        ? targetChanged
        : undefined,
    inactive: fixed ? { code: 'SCHEDULE_NO_LONGER_ACTIVE' } : undefined,
    readOptions: {
      validateEarlyBufferRecovery: true,
      ...(fixed && {
        readIf: (data) => data.providerExecutionId === fixed.pause.providerExecutionId,
      }),
    },
    rejectMissingState: (state) => (fixed && !state ? targetChanged : undefined),
    publicSchedule: (id) => Boolean(id && !fixed),
    acknowledgement: { ...(!fixed && { streamId }), conversationId, status: 'resuming' },
    start: (job, provider, userId) =>
      createResumeExecution(
        fixed,
        job,
        streamId,
        conversationId,
        provider,
        userId,
        jobs,
        record,
        onDrainError,
      ),
  };
}

function createResumeExecution(
  fixed: Target | undefined,
  job: GenerationJob,
  streamId: string,
  conversationId: string,
  provider: string,
  userId: string,
  jobs: Jobs,
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  onDrainError: (error: unknown) => void,
): ResumeExecution {
  const attempt = fixed && { ...fixed.pause, attempt: provider };
  let started = false;
  let terminal: ResumeOutcome | undefined;
  return {
    claimOptions: (options) => ({ ...options, ...(attempt && { fixed: attempt }) }),
    releaseArgs: attempt ? [attempt] : [],
    canRollback: (current) => !fixed || matchesFixedApproval(current, fixed),
    previousProvider: fixed ? [fixed.pause.providerExecutionId] : [],
    provider: fixed ? [provider] : [],
    completeOptions: fixed ? [{ expectedProviderExecutionId: provider }] : [],
    errorMessage: (message) => (fixed ? GENERIC_RESUME_ERROR : message),
    ownsClaim: (current) =>
      !!fixed &&
      current?.createdAt === job.createdAt &&
      current.status === 'running' &&
      current.metadata?.providerExecutionId === provider,
    beginFixed: () => {
      if (!fixed) return;
      return jobs
        .beginProviderExecution(streamId, job.createdAt, provider, randomUUID())
        .then((ok) => {
          started = ok;
          if (!ok) throw new Error('Fixed schedule resume ownership changed');
        });
    },
    beginPublic: () => {
      if (fixed) return;
      return jobs.beginProviderExecution(streamId, job.createdAt, provider).then((ok) => {
        if (!ok)
          throw Object.assign(new Error('Generation stopped before provider resume'), {
            code: 'RUN_REPLACED',
          });
      });
    },
    assertPublicStaleFence: () => {
      if (fixed) throw new Error('Fixed schedule resume fence changed');
    },
    fixedProvider: fixed ? provider : undefined,
    canFinalizeAfterReadFailure: !fixed,
    canFinalize: (current) =>
      current?.createdAt === job.createdAt &&
      (!fixed || (started && current.providerExecutionId === provider)),
    stage: (outcome) => {
      terminal = outcome;
    },
    settle: (outcome, legacy) => {
      if (fixed) terminal = outcome;
      else if (legacy) return legacy();
    },
    async drain() {
      const drained = await (
        fixed && started && terminal
          ? jobs.markProviderExecutionDrained?.(
              streamId,
              job.createdAt,
              provider,
              undefined,
              terminal,
            )
          : jobs.markProviderExecutionDrained?.(streamId, job.createdAt, provider)
      )?.catch(onDrainError);
      if (!fixed || !started || !drained || !terminal) return;
      await record({
        scheduleId: job.metadata.scheduleId,
        scheduledFor: job.metadata.scheduledFor,
        streamId,
        jobCreatedAt: job.createdAt,
        providerExecutionId: provider,
        conversationId,
        ...terminal,
      });
    },
    save: (save) => persistFixedOccurrence(job.metadata, userId, conversationId, save),
  };
}

export function recordPublicScheduleResumeOutcome(
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  provider: string | undefined,
  outcome: RecordScheduleOutcomeInput,
): Promise<boolean> | undefined {
  if (outcome.scheduleId && !provider) return record(outcome);
}

export function resumedTerminalOptions(provider?: string): {
  persistencePending: true;
  expectedProviderExecutionId?: string;
} {
  return { persistencePending: true, ...(provider && { expectedProviderExecutionId: provider }) };
}

export function resumedTerminalOutcome(
  outcome: ResumeOutcome,
  publication?: { persistenceFailed: boolean; publicationFenced?: true },
  provider?: string,
): ResumeOutcome {
  if (provider && (publication?.persistenceFailed || publication?.publicationFenced))
    return { status: 'error', error: GENERIC_RESUME_ERROR };
  return outcome;
}

export function resumedTerminalFailure(
  error: unknown,
  streamId: string,
  provider?: string,
): ResumeOutcome {
  if (!provider) throw error;
  logGenerationResumeFailure(error, streamId);
  return { status: 'error', error: GENERIC_RESUME_ERROR };
}
