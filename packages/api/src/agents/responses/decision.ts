import { isDeepStrictEqual } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { ViolationTypes, responseReviewDecisionSchema } from 'librechat-data-provider';
import type {
  AppConfig,
  ResponseOwner,
  ResponseStorage,
  StoredResponseRecord,
} from '@librechat/data-schemas';
import type {
  Agents,
  ResponseReviewDecision,
  ResponseReviewDecisionReceipt,
} from 'librechat-data-provider';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ToolInputResumeValue } from '../hitl/input';
import type { GenerationJob } from '~/types/stream';
import type { DecisionHold } from '../balance';
import { resolveAskUserQuestionResume, resolveToolApprovalResume } from '../hitl/resume';
import { responseTenantId, responseProcessId } from './scope';
import { resolveToolInputResume } from '../hitl/input';
import { canonicalResponseJSON } from './background';
import { publishResponseDispatch } from './outbox';

export type ResponseDecisionResolution =
  | {
      type: 'ask_user_question';
      value: Extract<
        ReturnType<typeof resolveAskUserQuestionResume>,
        { resumeValue: object }
      >['resumeValue'];
    }
  | {
      type: 'tool_approval';
      value: Extract<
        ReturnType<typeof resolveToolApprovalResume>,
        { resumeValue: object }
      >['resumeValue'];
    }
  | { type: 'tool_input'; value: ToolInputResumeValue };

/** Keep question batches distinct from arbitrary tool-call identifiers. */
export function resolveResponseReviewDecision(
  action: Pick<Agents.PendingAction, 'payload'>,
  decision: ResponseReviewDecision,
): { resolution: ResponseDecisionResolution } | { status: 400 | 403 } {
  if (action.payload?.type === 'ask_user_question') {
    const mapped = resolveAskUserQuestionResume(action.payload, decision);
    return 'resumeValue' in mapped
      ? { resolution: { type: 'ask_user_question', value: mapped.resumeValue } }
      : { status: mapped.status };
  }
  if (action.payload?.type === 'tool_approval') {
    const mapped = resolveToolApprovalResume(action.payload, decision.decisions ?? []);
    return 'resumeValue' in mapped
      ? { resolution: { type: 'tool_approval', value: mapped.resumeValue } }
      : { status: mapped.status };
  }
  if (action.payload?.type === 'tool_input') {
    const mapped = resolveToolInputResume(action.payload, decision.inputs);
    return 'resumeValue' in mapped
      ? { resolution: { type: 'tool_input', value: mapped.resumeValue } }
      : { status: mapped.status };
  }
  return { status: 400 };
}

export interface ResponseDecisionDependencies {
  onDispatchError?: (error: unknown) => void;
  storage: ResponseStorage;
  jobs: Pick<GenerationJobManagerClass, 'getJob'>;
  /** The process holding the paused runs whose decisions arrive here. */
  processId?: () => Promise<string | undefined>;
  /** The owner's current config while the original credential still has access, else `false`. */
  authorize: (record: StoredResponseRecord) => Promise<AppConfig | false>;
  /** Holds the cost of resuming against the owner's balance, for the worker of this intent. */
  hold: (
    record: StoredResponseRecord,
    intentId: string,
    appConfig: AppConfig,
  ) => Promise<DecisionHold>;
  /** Mandatory current source/content/project/checkpoint preflight, including equivalent retries. */
  validate: (input: {
    record: StoredResponseRecord;
    job: GenerationJob;
    action: Agents.PendingAction;
    decision: ResponseReviewDecision;
    resolution: ResponseDecisionResolution;
  }) => Promise<boolean>;
  /** Only publish the immutable saved intent; never execute inline. Worker admission repeats live checkpoint/content authority. */
  enqueue: (record: StoredResponseRecord) => Promise<void>;
  now?: () => number;
}

export type ResponseDecisionResult =
  | { ok: true; receipt: ResponseReviewDecisionReceipt }
  | { ok: false; status: 400 | 403 | 404 | 409 | 429 | 503; code: string };

export type ResponseDecisionSubmission = (
  owner: ResponseOwner,
  responseId: string,
  input: unknown,
) => Promise<ResponseDecisionResult>;

function terminal(record: StoredResponseRecord): boolean {
  return ['completed', 'failed', 'incomplete', 'cancelled'].includes(record.status);
}

/** Owner submission is a validated immutable intent, not an execution or approval-claim endpoint. */
export function createResponseDecisionSubmission(
  deps: ResponseDecisionDependencies,
): ResponseDecisionSubmission {
  return async (
    owner: ResponseOwner,
    responseId: string,
    input: unknown,
  ): Promise<ResponseDecisionResult> => {
    const invalid = { ok: false, status: 400, code: 'invalid_response_decision' } as const;
    const unavailable = { ok: false, status: 409, code: 'response_action_unavailable' } as const;
    const missing = { ok: false, status: 404, code: 'response_not_found' } as const;
    const parsed = responseReviewDecisionSchema.safeParse(input);
    if (!parsed.success) return invalid;
    const decision = {
      ...parsed.data,
      ...(parsed.data.decisions
        ? {
            decisions: [...parsed.data.decisions].sort((a, b) =>
              a.tool_call_id < b.tool_call_id ? -1 : Number(a.tool_call_id !== b.tool_call_id),
            ),
          }
        : {}),
    };
    let record = await deps.storage.read(owner, responseId);
    const appConfig = record != null && (await deps.authorize(record));
    if (!record || !appConfig) return missing;
    const review = record.review;
    if (
      !review?.pendingActionJSON ||
      review.actionId !== decision.actionId ||
      record.generationCreatedAt == null ||
      record.pendingTerminal ||
      record.cancellationRequestedAt != null
    )
      return unavailable;
    const epoch = record.generationCreatedAt;
    const identity = {
      userId: record.userId,
      tenantId: record.tenantId,
      agentId: record.agentId,
      conversationId: record.conversationId,
      sourceKeyId: record.sourceKeyId,
      requestJSON: record.requestJSON,
    };
    let action: Agents.PendingAction;
    try {
      action = JSON.parse(review.pendingActionJSON);
    } catch {
      throw new Error('Response decision action is unavailable');
    }
    if (
      !action ||
      action.actionId !== review.actionId ||
      action.streamId !== responseId ||
      action.responseMessageId !== responseId ||
      action.conversationId !== record.conversationId ||
      action.threadId !== record.conversationId ||
      action.expiresAt !== review.expiresAt
    )
      return unavailable;
    const kind = action.payload?.type;
    if (
      (kind !== 'tool_approval' && decision.decisions != null) ||
      (kind !== 'ask_user_question' && (decision.answer != null || decision.answers != null)) ||
      (kind !== 'tool_input' && decision.inputs != null) ||
      (decision.answer != null && decision.answers != null)
    )
      return invalid;
    const mapped = resolveResponseReviewDecision(action, decision);
    if (!('resolution' in mapped)) {
      if (mapped?.status === 403)
        return { ok: false, status: 403, code: 'response_decision_rejected' };
      return invalid;
    }
    const decisionJSON = canonicalResponseJSON(decision);
    const resolutionJSON = canonicalResponseJSON(mapped.resolution.value);
    const fingerprint = createHash('sha256').update(decisionJSON).digest('hex');
    const sameIntent = (value: StoredResponseRecord) =>
      value.generationCreatedAt === epoch &&
      value.userId === identity.userId &&
      responseTenantId(value.tenantId) === responseTenantId(identity.tenantId) &&
      value.agentId === identity.agentId &&
      value.conversationId === identity.conversationId &&
      value.sourceKeyId === identity.sourceKeyId &&
      value.requestJSON === identity.requestJSON &&
      value.resume?.actionId === decision.actionId &&
      value.resume.previousProviderExecutionId === review.providerExecutionId &&
      value.resume.fingerprint === fingerprint &&
      value.resume.resolutionJSON === resolutionJSON &&
      value.resume.decisionJSON === decisionJSON;
    if (record.resume && !sameIntent(record)) return unavailable;
    const receipt = (value: StoredResponseRecord): ResponseDecisionResult => {
      if (!value.resume) throw new Error('Response decision receipt is unavailable');
      return {
        ok: true,
        receipt: {
          responseId,
          actionId: decision.actionId,
          intentId: value.resume.intentId,
          status: terminal(value) ? 'settled' : 'queued',
        },
      };
    };
    if (terminal(record)) return record.resume ? receipt(record) : unavailable;
    const now = (deps.now ?? Date.now)();
    const admitted = record.resume?.state === 'admitted';
    if (!['requires_action', 'in_progress'].includes(record.status)) return unavailable;
    const job = await deps.jobs.getJob(responseId);
    if (
      !job ||
      job.createdAt !== record.generationCreatedAt ||
      job.metadata.userId !== record.userId ||
      responseTenantId(job.metadata.tenantId) !== responseTenantId(record.tenantId) ||
      job.metadata.agent_id !== record.agentId ||
      job.metadata.endpoint !== 'responses' ||
      job.metadata.conversationId !== record.conversationId ||
      job.metadata.responseMessageId !== responseId
    )
      return unavailable;
    // Approval resolution may commit before Mongo admission. An equivalent retry
    // requeues that exact saved segment, even after the consumed pause expires.
    const resolvedIntent =
      record.resume != null &&
      job.status === 'running' &&
      record.resume.providerExecutionId !== review.providerExecutionId &&
      job.metadata.providerExecutionId === record.resume.providerExecutionId;
    if (
      !resolvedIntent &&
      (admitted ||
        review.expiresAt <= now ||
        job.metadata.providerExecutionId !== review.providerExecutionId ||
        job.status !== 'requires_action' ||
        job.metadata.providerDrained !== true ||
        job.metadata.terminalPersistencePending === true ||
        !isDeepStrictEqual(JSON.parse(JSON.stringify(job.metadata.pendingAction ?? null)), action))
    )
      return unavailable;
    if (!(await deps.validate({ record, job, action, decision, resolution: mapped.resolution })))
      return { ok: false, status: 403, code: 'response_decision_rejected' };
    if (!record.resume) {
      // Whatever the decision: a rejection calls the model as well. Nothing is saved yet, so the
      // action stays open and can be decided again. A saved decision is past this check.
      const intentId = randomUUID();
      const hold = await deps.hold(record, intentId, appConfig);
      if (!hold.ok) return { ok: false, status: 429, code: ViolationTypes.TOKEN_BALANCE };
      try {
        const saved = await deps.storage.reserveResume(
          owner,
          responseId,
          {
            generationCreatedAt: epoch,
            intentId,
            actionId: decision.actionId,
            previousProviderExecutionId: review.providerExecutionId,
            providerExecutionId: randomUUID(),
            processId: await responseProcessId(record, deps.processId),
            fingerprint,
            decisionJSON,
            resolutionJSON,
          },
          now,
        );
        if (!saved.ok) return unavailable;
        record = saved.record;
      } catch (error) {
        const current = await deps.storage.read(owner, responseId);
        if (!current || !sameIntent(current)) throw error;
        record = current;
      } finally {
        // Another decision was first, or nothing was saved: no worker will come for this hold.
        if (record.resume?.intentId !== intentId) await hold.release();
      }
    }
    const current = await deps.storage.read(owner, responseId);
    if (!current || !(await deps.authorize(current))) return missing;
    if (!sameIntent(current) || current.pendingTerminal || current.cancellationRequestedAt != null)
      return unavailable;
    await publishResponseDispatch(
      { storage: deps.storage, enqueue: deps.enqueue, onError: deps.onDispatchError },
      current,
      'resume',
    );
    return receipt(current);
  };
}
