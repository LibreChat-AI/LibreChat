import { logger, A2A_TASK_PREFIX } from '@librechat/data-schemas';
import {
  ErrorTypes,
  checkpointerSchema,
  channelPreviewConfigSchema,
  responseReviewDecisionSchema,
} from 'librechat-data-provider';
import type {
  ToolApprovalInterruptPayload,
  HumanInterruptPayload,
  EventHandler,
  IState,
  Run,
} from '@librechat/agents';
import type {
  AgentMethods,
  ResponseTerminalReceipt,
  StoredResponseRecord,
} from '@librechat/data-schemas';
import type {
  Agents,
  TMessage,
  TAgentsEndpoint,
  ChannelRunFailureCode,
} from 'librechat-data-provider';
import type { Request, Response as HttpResponse } from 'express';
import type { ExecuteAgentRunParams, AgentExecutionConnection } from '../remote/host';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { MarkToolApprovalAllowAlwaysOptions } from '../hitl/allow';
import type { AgentExecutionEnrollment } from '../remote/lifecycle';
import type { ResponseTerminalCompletion } from './foreground';
import type { TurnContextPin } from '../turnContext/pin';
import type { ResponsesRunEnvelope } from '../envelope';
import type { AnswerPreview } from '../remote/preview';
import type { cancelPausedA2ATasks } from '../a2a/run';
import type { Response, ResponseError } from './types';
import type { ResponseAggregator } from './service';
import type { ReachableAgent } from '../traversal';
import type { ServerRequest } from '~/types/http';
import type { RunKeyReader } from './person';
import type { ResponseFile } from './files';
import type { createRun } from '../run';
import {
  pausedOutput,
  stoppedOutput,
  stoppedResponse,
  failedResponse,
  withoutOpenCalls,
  responseOutputText,
  seedResponseAggregator,
  combineResponseSegments,
} from './segments';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  createResponseExecutionConfirmation,
} from './completion';
import {
  computeAgentRequestFingerprint,
  computeLegacyAgentRequestFingerprint,
  pickResumeContext,
} from '../hitl/policy';
import {
  markToolApprovalAllowAlways,
  resolveRunToolApprovalAllows,
  recordToolApprovalAllows,
} from '../hitl/allow';
import {
  getApprovalTtlMs,
  resolveCheckpointerConfig,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
} from '../checkpointer';
import {
  getRunDiscoveredTools,
  getRunMCPToolAliases,
  extractInvokedSkillsFromPayload,
} from '../run';
import {
  responseInputs,
  responseSubagents,
  responseContextMeta,
  responseUsageRecord,
} from './types';
import { markNativeCodeToolApprovalRequests, resolveStoredCodeApprovalMode } from '../hitl/byom';
import { cleanupMCPRequestContextForReq, getMCPRequestContext } from '~/mcp/request';
import { createsAutomation, resolveRunApproval } from '../automations/approval';
import { captureAuthoredSkills, restoreAuthoredSkills } from '../authored';
import { FileInputError, isMissingFileInput } from '../remote/documentUrl';
import { createHandoffTitles, handoffOutcomes } from '../remote/handoffs';
import { AgentRunBalanceError, getAgentErrorMetadata } from '../errors';
import { isToolInputResume, readAnsweredInputs } from '../hitl/input';
import { checkpointOwnerNamespacePrefix } from '~/stream/checkpoints';
import { buildAggregatedOutput, generateResponseId } from './service';
import { PreflightError, refusedMCP } from '../authority/readiness';
import { resolveAgentBuilderAllowAlwaysPolicy } from '../builder';
import { assertCodeExecutionApprovalBinding } from '../execution';
import { storedToolContinuationReference } from './continuation';
import { readResponseProjectionState } from './projectionState';
import { getBackgroundResponseWorkerAdmission } from './worker';
import { getChatProjectContextKey } from '~/projects/context';
import { buildPendingBackgroundResponse } from './background';
import { resolveSkillLearningRun } from '~/skills/learning';
import { resolveResponseContinuation } from './persistence';
import { SubmissionRefusedError } from '../hooks/refusal';
import { captureRunPendingAction } from '../hitl/capture';
import { cleanupResponseCheckpoint } from './checkpoint';
import { createAnswerPreview } from '../remote/preview';
import { createResponseRetirement } from './retirement';
import { isNothingToSendError } from '../remote/empty';
import { isRunOfOwner, isRunOfPerson } from './person';
import { collectReachableAgents } from '../traversal';
import { copySubagentBuffers } from '../aggregation';
import { readPausedFiles } from '../hitl/missing';
import { readChatTurnState } from '../chat/state';
import { pauseResponseForReview } from './pause';
import { hasAskingTools } from '../hitl/asking';
import { SdkAgentRuntimeError } from '../sdk';
import { withTimeout } from '~/utils/promise';
import { mergeResponseFiles } from './files';
import { A2ARunError } from '../a2a/errors';
import { responseTenantId } from './scope';

/** The default of `remoteApi.background.stoppedOutputTimeoutMs`, for a config without the block. */
const STOPPED_OUTPUT_TIMEOUT_MS = 2000;

type RunChoices = Pick<Parameters<typeof createRun>[0], 'approvalCard' | 'codeApprovalMode'>;
/** Kept with a pause, so that the run that goes on asks as the one that paused. */
const ASKS_EACH_TIME = 'asksEachTime';
type TerminalResponse = Response & { status: ResponseTerminalReceipt['status'] };
type ReviewAgent = NonNullable<Parameters<typeof captureRunPendingAction>[0]['agents'][number]> &
  NonNullable<Parameters<typeof markNativeCodeToolApprovalRequests>[1][number]> &
  NonNullable<NonNullable<MarkToolApprovalAllowAlwaysOptions['agents']>[number]>;
interface ReviewAgentNode
  extends Omit<ReviewAgent, keyof ReachableAgent<never>>,
    ReachableAgent<ReviewAgentNode> {}

/** Capture and rebuild must describe the same initialized participant identities. */
function responseParticipantIds(primaryId: string, agents: readonly ReviewAgentNode[]): string[] {
  const participants = new Set<string>([primaryId]);
  for (const agent of agents) {
    if (typeof agent.id !== 'string' || !agent.id)
      throw new Error('Response graph participant identity unavailable');
    participants.add(agent.id);
  }
  return [...participants];
}

function responseBody(value: unknown): value is TerminalResponse {
  return (
    value != null &&
    typeof value === 'object' &&
    'object' in value &&
    value.object === 'response' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'model' in value &&
    typeof value.model === 'string' &&
    'status' in value &&
    ['completed', 'failed', 'incomplete', 'cancelled'].includes(String(value.status)) &&
    'output' in value &&
    Array.isArray(value.output)
  );
}

export interface ResponseExecutionRuntime {
  completion?: ResponseTerminalCompletion;
  responseId: string;
  /** A background worker run, whose events go to a stream the owner can follow. */
  background: boolean;
  /** When a background response was accepted: the same for every worker that takes part in it. */
  acceptedAt?: Date;
  inputChain: <T extends { messageId?: string; parentMessageId?: string }>(chain: {
    messages: T[];
    parentMessageId: string;
  }) => {
    messages: T[];
    parentMessageId: string;
    /** The newest message of the thread that is stored already; its files are found from there. */
    lastStoredId: string;
    intervention?: 'input' | 'output';
  };
  graphOptions: (
    agents?: Parameters<typeof createRun>[0]['agents'],
  ) => Promise<
    Pick<
      Parameters<typeof createRun>[0],
      | 'hitlCapable'
      | 'discoveredToolNames'
      | 'reviewedToolApprovals'
      | 'sessionStartSource'
      | 'sdkResumeState'
      | 'resumeAction'
      | 'checkpointNamespace'
      | 'toolApprovalStorage'
      | 'previewFollow'
      | 'toolApprovalAllows'
      | 'skillLearning'
      | 'approvalCard'
      | 'codeApprovalMode'
    >
  >;
  seedAggregator: (aggregator: ResponseAggregator | null) => void;
  composeResponse: (response: Response) => Response;
  /** The files of the whole run, with those a reply kept when it paused; nothing without new ones,
   *  since a reply keeps the files it has. */
  composeFiles: (files: ResponseFile[]) => Promise<unknown[] | undefined>;
  visibleOutputTokens: (current: number) => number;
  completeTurn: <T>(
    input: {
      run: Pick<Run<IState>, 'getInterrupt'> & Parameters<typeof getRunDiscoveredTools>[0];
      execution: AgentExecutionEnrollment;
      agents: Parameters<typeof createRun>[0]['agents'];
      buildPartial: () => Response;
      visibleOutputTokens: number;
      /** What the prompts of the run start from, if it pauses. */
      turnContextPin?: TurnContextPin;
      persistence: {
        saveConversation: () => Promise<void>;
        saveInput: () => Promise<void>;
        saveOutput: (partial: Response) => Promise<Partial<TMessage> | void>;
        prepareStopped?: (stopped: Response) => Promise<string>;
      };
    },
    complete: () => Promise<T>,
  ) => Promise<T | undefined>;
  /** The skills that the model called in this turn before it paused; none for a new turn. */
  pausedSkills: () => string[];
  /** How the turn counted and shortened its context before it paused; nothing for a new turn. */
  pausedContextMeta: () => Response[typeof responseContextMeta];
  /** Call with the run's own tool handler, not a wrapped one: the skills that the agent writes stay
   *  known to it after a pause. */
  keepAuthoredSkills: (handler: EventHandler) => void;
  /** Keeps which files the run found, for its next pause. Ends one that lacks a file it paused with. */
  holdFiles: (found: string[], read: (ids: string[]) => Promise<unknown[]>) => Promise<void>;
  /** A resumed checkpoint needs the same history prefix as the run that paused. */
  checkpointInstructions?: (present: boolean) => boolean | 'legacy';
  /** A rebuilt graph restores messages from its checkpoint, not from a fresh input turn. */
  graphMessages: <T>(messages: T[]) => T[];
  /** Publishes the answer so far on the run's job, for a channel that shows it while it is
   *  written; nothing for other runs or when the channel preview is off. */
  answerPreview?: (execution: { createdAt: number }) => AnswerPreview | undefined;
  toolContext: (execution: { createdAt: number }) => {
    streamId: string | null;
    jobCreatedAt?: number;
  };
  connection?: AgentExecutionConnection;
  hooks: Pick<
    ExecuteAgentRunParams<unknown>,
    | 'onEnrolled'
    | 'afterPause'
    | 'afterSettle'
    | 'release'
    | 'clientRequestId'
    | 'resume'
    | 'retainTerminalPersistence'
  >;
  /** The response of a run that failed, with what it had written and why it ended. */
  failed: (response: Response, error: unknown) => Response & { status: 'failed' };
  processRun: (
    run: Pick<Run<IState>, 'processStream' | 'resume'> &
      Partial<Pick<Run<IState>, 'getHandoffOutcome'>>,
    ...args: Parameters<Run<IState>['processStream']>
  ) => ReturnType<Run<IState>['processStream']>;
  resolveContinuation: (envelope: ResponsesRunEnvelope) => Promise<{
    conversationId: string;
    parentMessageId: string;
    ownBranch?: boolean;
  }>;
}

/** The error a failed background response reports; a refusal for balance keeps its OpenAI code. */
export function backgroundFailure(error: unknown, message: string, resumed = false): ResponseError {
  if (error instanceof AgentRunBalanceError) return { type: error.type, code: error.code, message };
  // A strict run refused because an MCP server it needs did not load, as a foreground one is.
  if (error instanceof PreflightError)
    return {
      type: error.status === 503 ? 'server_error' : 'invalid_request',
      code: error.code,
      message,
    };
  if (error instanceof A2ARunError || error instanceof SdkAgentRuntimeError) {
    const meta = getAgentErrorMetadata(error);
    return {
      type: meta?.status != null && meta.status < 500 ? 'invalid_request' : 'server_error',
      code: meta?.code ?? error.code,
      message,
    };
  }
  if (error instanceof SubmissionRefusedError)
    return { type: 'invalid_request', code: error.body.code, message };
  if (isNothingToSendError(error))
    return { type: 'invalid_request', code: ErrorTypes.EMPTY_MESSAGES, message };
  if (resumed && isMissingFileInput(error))
    return {
      type: 'invalid_request',
      code: ErrorTypes.FILE_UNAVAILABLE,
      message: 'A file this answer needs is no longer available.',
    };
  return { type: 'server_error', code: 'execution_failed', message };
}

const UNEXPLAINED_FAILURE = 'The Agent could not complete this request.';

/** What a person who answered a plain question of the agent has approved. */
const NO_CALLS: ToolApprovalInterruptPayload = {
  type: 'tool_approval',
  action_requests: [],
  review_configs: [],
};

/** What a failed run is stored with. It has to end whatever the error is like to read. */
function storedFailure(
  error: unknown,
  describe: (error: unknown) => string,
  resumed: boolean,
): ResponseError {
  try {
    return backgroundFailure(error, describe(error), resumed);
  } catch {
    return { type: 'server_error', code: 'execution_failed', message: UNEXPLAINED_FAILURE };
  }
}

/** Ends the stored response of a worker request refused before its run was enrolled. Nothing else
 *  would: the queue stops delivering it, and its owner would wait for it until it expires. */
export async function retireWorkerResponse(
  req: Request,
  jobs: Parameters<typeof createResponseRetirement>[0]['jobs'],
  cancelPausedA2A?: typeof cancelPausedA2ATasks,
): Promise<void> {
  const admission = getBackgroundResponseWorkerAdmission(req);
  if (!admission) return;
  const { record, storage, getOwnerText } = admission;
  const retire = createResponseRetirement({
    jobs,
    storage,
    getOwnerText,
    cleanupCheckpoint: cleanupResponseCheckpoint,
    cancelPausedA2A: cancelPausedA2A
      ? (tasks) => cancelPausedA2A(tasks, (req as ServerRequest).config)
      : undefined,
  });
  if ((await retire(record, record.responseId)) !== 'stopped')
    throw new Error('Background response retirement is pending');
}

/** How the request key of a run that answers a channel message begins. */
const CHANNEL_PREFIX = 'channel:';

/** How often a run writes its answer so far, or nothing when nobody follows it. */
function previewInterval(
  requestKey: string,
  agents: Partial<TAgentsEndpoint> | undefined,
): number | undefined {
  if (requestKey.startsWith(A2A_TASK_PREFIX)) return agents?.remoteApi?.a2a?.streamIntervalMs;
  if (!requestKey.startsWith(CHANNEL_PREFIX)) return undefined;
  const settings = channelPreviewConfigSchema.safeParse(agents?.channels?.preview ?? {});
  return settings.success && settings.data.mode !== 'off' ? settings.data.intervalMs : undefined;
}

/** Adapt only trusted background-worker requests; normal Responses keeps its synchronous lifecycle. */
export function createResponseExecutionRuntime(
  req: Request,
  res: HttpResponse,
  continuation: Parameters<typeof resolveResponseContinuation>[2] & {
    generateResponseId?: () => string;
    getRemoteAgentNames?: AgentMethods['getRemoteAgentNames'];
    /** What a background response's owner is told about a run that failed. */
    describeFailure: (error: unknown) => string;
    failureReason?: (error: unknown) => ChannelRunFailureCode | undefined;
    jobs?: Pick<
      GenerationJobManagerClass,
      'getJob' | 'abortJob' | 'endWatch' | 'finishProviderTerminalPersistence'
    > &
      Partial<Pick<GenerationJobManagerClass, 'updateMetadata'>>;
    pluginHookSource?: MarkToolApprovalAllowAlwaysOptions['pluginHookSource'];
    toolApprovalStorage?: Parameters<typeof createRun>[0]['toolApprovalStorage'];
    previewFollow?: Parameters<typeof createRun>[0]['previewFollow'];
    addConvoToolApprovalAllows?: Parameters<
      typeof recordToolApprovalAllows
    >[0]['addConvoToolApprovalAllows'];
    /** Skill learning lookups, loaded only when an interactive run builds the gate. */
    skillLearningDeps?: Parameters<typeof resolveSkillLearningRun>[0]['deps'];
    getAgentApiKeyById?: RunKeyReader['getAgentApiKeyById'];
    cancelPausedA2A?: typeof cancelPausedA2ATasks;
  },
): ResponseExecutionRuntime {
  const admission = getBackgroundResponseWorkerAdmission(req);
  if (
    admission &&
    (!continuation.jobs?.finishProviderTerminalPersistence || !continuation.jobs.abortJob)
  )
    throw new Error('Response terminal publication release capability is unavailable');
  const agentsConfig = (req as ServerRequest).config?.endpoints?.agents;
  const interactive =
    admission?.interactive === true &&
    continuation.jobs != null &&
    resolveCheckpointerConfig(agentsConfig?.checkpointer).type === 'mongo';
  let checkpoint: { checkpointNamespace: string; checkpointConfigJSON: string } | undefined;
  let enrolledExecution: AgentExecutionEnrollment | undefined;
  let rememberedTools: string[] = [];
  /** What the person decided about approvals, as the run started with it. */
  let choices: RunChoices = {};
  /** The run acts for a key's owner: an earlier "Always allow" creates no automation in it. */
  let asksEachTime = false;
  let responseHadInstructions: boolean | 'legacy' | undefined;
  let responseParentMessageId: string | undefined;
  let prefix: Response | undefined;
  let toolHandler: EventHandler | undefined;
  const seeded = new WeakSet<ResponseAggregator>();
  let live: ResponseAggregator | undefined;
  let handoffs: ReturnType<typeof createHandoffTitles> | undefined;
  let outcome: Run<IState>['getHandoffOutcome'] | undefined;
  /** The handoffs of this answer as they stand. One confirmed before a pause stays confirmed,
   *  however little the run that goes on from it got to do. Nothing here waits. */
  function channelTasks() {
    const tasks =
      handoffs && live ? handoffOutcomes(live.toolCalls, outcome?.()?.transitions) : undefined;
    const paused = admission?.resume ? admission.record.review?.channelHandoffs : undefined;
    if (!paused) return tasks;
    const merged = new Map(tasks?.map((task) => [task.id, task]));
    for (const task of paused)
      merged.set(task.id, { ...(merged.get(task.id) ?? task), status: 'complete' });
    return [...merged.values()];
  }
  let finishedCalls: ReadonlySet<string> | undefined;
  /** Adds what the owner answered in the pause this run goes on from. */
  function addAnswers(response: Response, { review, resume }: StoredResponseRecord): void {
    const resolution: unknown = JSON.parse(resume?.resolutionJSON ?? 'null');
    if (!isToolInputResume(resolution)) return;
    const action: Agents.PendingAction = JSON.parse(review?.pendingActionJSON ?? 'null');
    const inputs = new Map(response[responseInputs]);
    for (const { toolCallId, input } of readAnsweredInputs(action, resolution.answers))
      inputs.set(toolCallId, [...(inputs.get(toolCallId) ?? []), input]);
    response[responseInputs] = inputs;
  }
  function previous(): Response | undefined {
    if (!admission?.resume) return;
    if (prefix) return prefix;
    let restored: Response;
    try {
      restored = JSON.parse(admission.record.review?.partialResponseJSON ?? 'null');
    } catch {
      throw new Error('Response resume output is unavailable');
    }
    if (
      !restored ||
      restored.id !== admission.record.responseId ||
      restored.model !== admission.record.agentId ||
      !Array.isArray(restored.output) ||
      !restored.background ||
      !restored.store
    )
      throw new Error('Response resume output identity changed');
    const projection = admission.record.review?.projectionJSON;
    if (projection !== undefined) readResponseProjectionState(restored, JSON.parse(projection));
    addAnswers(restored, admission.record);
    prefix = restored;
    return prefix;
  }
  function visibleOutputTokens(current: number): number {
    if (!admission?.resume) return current;
    const prior = admission.record.review?.visibleOutputTokens;
    if (
      prior == null ||
      !Number.isSafeInteger(prior) ||
      prior < 0 ||
      !Number.isSafeInteger(current) ||
      current < 0 ||
      !Number.isSafeInteger(prior + current)
    )
      throw new Error('Response visible token counter is unavailable');
    return prior + current;
  }
  function composeResponse(response: Response): Response {
    const prior = previous();
    return prior && admission?.resume
      ? combineResponseSegments(prior, response, admission.resume.intentId)
      : response;
  }
  async function composeFiles(files: ResponseFile[]): Promise<unknown[] | undefined> {
    if (!files.length) return;
    if (!admission?.resume) return files;
    const { userId, responseId } = admission.record;
    const paused = await continuation.getMessage({ user: userId, messageId: responseId });
    return mergeResponseFiles(paused?.attachments ?? [], files);
  }
  let candidate: TerminalResponse | undefined;
  let failedTurn: { response: TerminalResponse; turnJSON: string } | undefined;
  let heldFiles: string[] | undefined;
  const describeEnd = (error: unknown) =>
    storedFailure(error, continuation.describeFailure, admission?.resume != null);
  const completion = admission
    ? createResponseCompletion({
        storage: admission.storage,
        getOwnerText: admission.getOwnerText,
        cleanupCheckpoint: cleanupResponseCheckpoint,
        confirmExecution: createResponseExecutionConfirmation(continuation.jobs!),
        releaseExecution: createResponseExecutionRelease(continuation.jobs!),
      })
    : undefined;
  const hooks: Pick<
    ExecuteAgentRunParams<unknown>,
    | 'onEnrolled'
    | 'afterPause'
    | 'afterSettle'
    | 'release'
    | 'clientRequestId'
    | 'resume'
    | 'retainTerminalPersistence'
  > = admission
    ? {
        retainTerminalPersistence: true,
        clientRequestId: admission.record.responseId,
        ...(admission.resume
          ? {
              resume: {
                generationCreatedAt: admission.resume.generationCreatedAt,
                providerExecutionId: admission.resume.providerExecutionId,
              },
            }
          : {}),
        onEnrolled: async (execution) => {
          enrolledExecution = execution;
          /* Opened before the 202 below: once the response has ended, the tool loader, the strict
           * check and the key's grant would find no context for this request. */
          getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
          const current = await admission.storage.read(
            admission.record,
            admission.record.responseId,
          );
          if (admission.resume) {
            if (
              !current ||
              current.generationCreatedAt !== execution.createdAt ||
              current.resume?.intentId !== admission.resume.intentId ||
              current.resume.state !== 'admitted' ||
              current.resume.providerExecutionId !== admission.resume.providerExecutionId ||
              current.status !== 'in_progress'
            )
              throw new Error('Background response resume enrollment changed');
            admission.record = current;
            if (current.cancellationRequestedAt != null) execution.abort();
            res.status(202).json({
              id: current.responseId,
              object: 'response',
              model: current.agentId,
              status: 'in_progress',
              background: true,
              store: true,
            });
            return;
          }
          if (!current || current.generationCreatedAt != null)
            throw new Error('Background response execution already published');
          const publishEnrollment = (
            record: StoredResponseRecord,
            status: 'queued' | 'in_progress',
          ) =>
            admission.storage.publish(record, record.responseId, record.revision, {
              status,
              responseJSON: JSON.stringify({ ...buildPendingBackgroundResponse(record), status }),
              generationCreatedAt: execution.createdAt,
              ...(admission.processId && { processId: admission.processId }),
            });
          const cancelled = current.cancellationRequestedAt != null;
          if (cancelled) execution.abort();
          let result = await publishEnrollment(current, cancelled ? 'queued' : 'in_progress');
          if (!result.ok && !cancelled) {
            const latest = await admission.storage.read(current, current.responseId);
            if (
              latest?.status === 'queued' &&
              latest.generationCreatedAt == null &&
              latest.cancellationRequestedAt != null
            ) {
              execution.abort();
              result = await publishEnrollment(latest, 'queued');
            }
          }
          if (!result.ok) throw new Error('Background response enrollment publication failed');
          admission.record = result.record;
          res.status(202).json({
            id: result.record.responseId,
            object: 'response',
            model: result.record.agentId,
            status: result.record.status,
            background: true,
            store: true,
          });
        },
        release: () => cleanupMCPRequestContextForReq(req),
        afterPause: async (execution) => {
          if (!execution.isPaused || !execution.ownsSettlement)
            throw new Error('Background response pause ownership changed');
          const current = await admission.storage.read(
            admission.record,
            admission.record.responseId,
          );
          if (current && current.generationCreatedAt !== execution.createdAt)
            throw new Error('Background response pause identity changed');
          if (
            current &&
            current.cancellationRequestedAt == null &&
            !['completed', 'failed', 'cancelled', 'incomplete'].includes(current.status)
          )
            return;
          if (!current) {
            const identity = await admission.storage.readCleanupIdentity(
              admission.record,
              admission.record.responseId,
              { ...admission.record, generationCreatedAt: execution.createdAt, ...checkpoint },
            );
            if (!identity?.retirement || identity.generationCreatedAt !== execution.createdAt)
              throw new Error('Background response pause retirement identity unavailable');
            const job = await continuation.jobs!.getJob(admission.record.responseId);
            if (!job) {
              // The owned settled pause proves local drain; this permits only checkpoint cleanup.
              if (identity.requiresCheckpointCleanup) {
                if (!identity.checkpointNamespace || !identity.checkpointConfigJSON)
                  throw new Error('Background response pause checkpoint identity unavailable');
                await cleanupResponseCheckpoint(
                  { ...identity, pendingTerminal: identity },
                  identity.checkpointNamespace,
                );
              }
              return;
            }
          }
          const stopped = await createResponseRetirement({
            storage: admission.storage,
            recoverTerminal: completion!.finish,
            jobs: continuation.jobs!,
            cleanupCheckpoint: cleanupResponseCheckpoint,
            cancelPausedA2A: continuation.cancelPausedA2A
              ? (tasks) => continuation.cancelPausedA2A?.(tasks, (req as ServerRequest).config)
              : undefined,
          })(admission.record, admission.record.responseId);
          if (stopped !== 'stopped')
            throw new Error('Background response pause retirement is pending');
        },
        afterSettle: async (execution, error) => {
          let current = await admission.storage.read(admission.record, admission.record.responseId);
          if (!current || current.generationCreatedAt == null) {
            const retired = await admission.storage.readCleanupIdentity(
              admission.record,
              admission.record.responseId,
              { ...admission.record, generationCreatedAt: execution.createdAt, ...checkpoint },
            );
            if (retired?.retirement && retired.generationCreatedAt === execution.createdAt)
              current = { ...admission.record, ...retired };
            else if (
              current?.status === 'cancelled' &&
              current.cancellationRequestedAt != null &&
              current.generationCreatedAt == null
            ) {
              // Stop won the enrollment CAS. This exact local attempt must still release its drain proof.
              await completion!.finish({ ...current, generationCreatedAt: execution.createdAt });
              return;
            }
          }
          if (!current || current.generationCreatedAt !== execution.createdAt)
            throw new Error('Background response settlement identity changed');
          if (['completed', 'failed', 'cancelled', 'incomplete'].includes(current.status)) {
            admission.record = await completion!.finish(current);
            return;
          }
          if (current.pendingTerminal || current.preparedTerminal) {
            admission.record = await completion!.finish(current);
            if (admission.record.preparedTerminal || admission.record.pendingTerminal)
              throw new Error('Background response terminal publication is pending');
            return;
          }
          const identity = await execution.confirmTerminalIdentity();
          // Normal manager teardown aborts the local signal too; only durable outcome/intent classifies Stop.
          const cancelled =
            identity.outcome === 'aborted' || current.cancellationRequestedAt != null;
          const kept = cancelled ? undefined : failedTurn;
          const result: TerminalResponse = candidate ?? {
            ...(kept?.response ?? previous() ?? buildPendingBackgroundResponse(current)),
            status: cancelled ? 'cancelled' : 'failed',
            completed_at: Math.floor(Date.now() / 1000),
            required_action: undefined,
            error: cancelled ? null : describeEnd(error),
            ...(!cancelled && { mcp: refusedMCP(error) }),
          };
          let final = result;
          const lacksFile = result.error?.code === ErrorTypes.FILE_UNAVAILABLE;
          // Nothing of a resumed run was kept, so it ends as if it was stopped while it paused.
          const paused =
            (cancelled || lacksFile) && !candidate && !kept ? current.review : undefined;
          if (cancelled)
            final = {
              ...result,
              ...(paused && { output: pausedOutput(paused.partialResponseJSON) }),
              status: 'cancelled',
              incomplete_details: null,
              completed_at: Math.floor(Date.now() / 1000),
              error: null,
            };
          else if (paused) final = { ...result, output: pausedOutput(paused.partialResponseJSON) };
          else if (
            (error || identity.outcome === 'error') &&
            (result.status === 'completed' || result.status === 'incomplete')
          )
            final = {
              ...result,
              status: 'failed',
              incomplete_details: null,
              completed_at: Math.floor(Date.now() / 1000),
              error: {
                type: 'server_error',
                code: 'execution_failed',
                message: UNEXPLAINED_FAILURE,
              },
            };

          const { getAgentApiKeyById } = continuation;
          if (
            final.status === 'failed' &&
            getAgentApiKeyById &&
            (await isRunOfPerson(req, { getAgentApiKeyById }).catch(() => false))
          ) {
            /** The run has to end whatever the error is like, or nothing is answered. */
            let reason: ChannelRunFailureCode | undefined;
            try {
              reason = continuation.failureReason?.(error);
            } catch {
              reason = undefined;
            }
            const runId = admission.record.requestKey.slice(CHANNEL_PREFIX.length);
            logger.warn('[Channels] A run failed', {
              runId,
              ref: runId.slice(-8),
              reason: reason ?? 'unknown',
            });
            if (reason) final = { ...final, reason };
          }

          admission.record = await completion!.stageAndFinish(current, {
            ...identity,
            status: final.status,
            responseJSON: JSON.stringify(final),
            channelHandoffs: channelTasks(),
            ...(paused?.stoppedTurnJSON != null && { turnJSON: paused.stoppedTurnJSON }),
            ...(!candidate && kept && { turnJSON: kept.turnJSON }),
            ...(checkpoint ??
              (admission.resume && current.review?.checkpointConfigJSON
                ? {
                    checkpointNamespace: admission.resume.checkpointNamespace,
                    checkpointConfigJSON: current.review.checkpointConfigJSON,
                  }
                : {})),
          });
        },
      }
    : {};

  const settle = hooks.afterSettle;
  async function prepare(response: Response, turnJSON?: string): Promise<void> {
    if (
      !admission ||
      !completion ||
      !enrolledExecution ||
      candidate ||
      !responseBody(response) ||
      response.id !== admission.record.responseId ||
      response.model !== admission.record.agentId ||
      response.store !== true
    )
      throw new Error('Background response output identity changed');
    const prepared = { ...response, background: true, store: true };
    const result = await completion.prepare(admission.record, {
      ...enrolledExecution.getPersistenceIdentity(),
      status: prepared.status,
      responseJSON: JSON.stringify(prepared),
      channelHandoffs: channelTasks(),
      ...(turnJSON == null ? {} : { turnJSON }),
      ...(checkpoint ??
        (admission.resume && admission.record.review?.checkpointConfigJSON
          ? {
              checkpointNamespace: admission.resume.checkpointNamespace,
              checkpointConfigJSON: admission.record.review.checkpointConfigJSON,
            }
          : {})),
    });
    if (result.retirement) return;
    admission.record = result;
    candidate = prepared;
  }
  /** What a run that ends early has written so far, with what was saved when it paused. */
  function written(record: StoredResponseRecord, aggregator: ResponseAggregator) {
    const pending = buildPendingBackgroundResponse(record);
    // What was saved at a pause still has the call that the run paused for.
    const usage = aggregator.readUsage?.();
    const {
      output,
      [responseSubagents]: subagents,
      [responseUsageRecord]: usageRecord,
    } = composeResponse({
      ...pending,
      output: stoppedOutput(buildAggregatedOutput(aggregator), finishedCalls),
      [responseSubagents]: copySubagentBuffers(aggregator.subagents),
      ...(usage && { [responseUsageRecord]: usage }),
    });
    return {
      pending,
      output: withoutOpenCalls(output),
      kept: {
        [responseSubagents]: subagents,
        ...(usageRecord && { [responseUsageRecord]: usageRecord }),
      },
    };
  }
  /** The end of a failed run is stored once it has settled. Its turn is composed before that,
   *  while its files are still tracked. */
  async function keepFailed(
    error: unknown,
    prepareTurn: (response: Response) => Promise<string>,
  ): Promise<void> {
    if (!admission || !live) return;
    const { pending, output, kept } = written(admission.record, live);
    const response = {
      ...failedResponse(previous() ?? pending, output, describeEnd(error)),
      ...kept,
    };
    failedTurn = { response, turnJSON: await prepareTurn(response) };
  }
  /**
   * Once a stopped run has drained, its canceller may end the response as well, and only this
   * process has the output. Saving it before the drain makes either of them end with it.
   */
  async function saveStopped(prepareTurn?: (response: Response) => Promise<string>): Promise<void> {
    if (!admission || !live || !enrolledExecution) return;
    const { pending, output, kept } = written(admission.record, live);
    // A handoff can come before any output, and its outcome is only here until it is saved.
    if (!output.length && !channelTasks()?.length) return;
    // The local signal also ends for other reasons; only the job records a Stop.
    const job = await continuation.jobs?.getJob(admission.record.responseId);
    if (job?.createdAt !== enrolledExecution.createdAt || job.status !== 'aborted') return;
    const response = {
      ...stoppedResponse(previous() ?? pending, output),
      ...kept,
    };
    // Nothing written adds nothing to the chat; a turn saved at a pause ends as it was saved.
    await prepare(
      response,
      output.length ? await prepareTurn?.(response) : admission.record.review?.stoppedTurnJSON,
    );
  }
  return {
    completion:
      admission && completion && settle
        ? {
            prepare,
            prepareStopped: (prepareTurn) =>
              withTimeout(
                saveStopped(prepareTurn),
                agentsConfig?.remoteApi?.background?.stoppedOutputTimeoutMs ??
                  STOPPED_OUTPUT_TIMEOUT_MS,
                'Saving stopped output timed out',
              ),
            keepFailed: (error, prepareTurn) =>
              withTimeout(
                keepFailed(error, prepareTurn),
                agentsConfig?.remoteApi?.background?.stoppedOutputTimeoutMs ??
                  STOPPED_OUTPUT_TIMEOUT_MS,
                'Keeping a failed turn timed out',
              ),
            afterSettle: async (execution, error) => {
              await settle(execution, error);
              if (
                !admission.record.preparedTerminal &&
                !admission.record.pendingTerminal &&
                !('retirement' in admission.record) &&
                admission.record.responseJSON &&
                ['completed', 'failed', 'incomplete', 'cancelled'].includes(admission.record.status)
              )
                return JSON.parse(admission.record.responseJSON) as Response;
            },
          }
        : undefined,
    composeResponse,
    composeFiles,
    inputChain(chain) {
      if (!admission?.resume) {
        responseParentMessageId = chain.parentMessageId;
        // New inputs are stored when the turn ends.
        const lastStoredId = chain.messages[0]?.parentMessageId ?? chain.parentMessageId;
        return { ...chain, lastStoredId };
      }
      const action: Agents.PendingAction = JSON.parse(
        admission.record.review?.pendingActionJSON ?? 'null',
      );
      const parent = action?.resumeContext?.responseParentMessageId;
      if (typeof parent !== 'string' || parent.length === 0)
        throw new Error('Response resumed input identity unavailable');
      responseParentMessageId = parent;
      const present = action.resumeContext?.responseHadInstructions;
      // Before this flag the graph used a pointer even with instructions.
      responseHadInstructions = typeof present === 'boolean' ? present : 'legacy';
      // The pause stored the reply, with the files the run had made by then.
      const saved = admission.record.review?.stoppedTurnJSON;
      const block = saved && JSON.parse(saved)?.providerBlock;
      return {
        messages: [],
        parentMessageId: parent,
        lastStoredId: admission.record.responseId,
        intervention: block === 'input' || block === 'output' ? block : undefined,
      };
    },
    visibleOutputTokens,
    seedAggregator(aggregator) {
      if (!aggregator || seeded.has(aggregator)) return;
      live = aggregator;
      const prior = previous();
      if (prior) seedResponseAggregator(aggregator, prior);
      seeded.add(aggregator);
      const signal = enrolledExecution?.signal;
      const note = () => {
        finishedCalls = new Set(aggregator.toolOutputs.keys());
      };
      if (signal?.aborted) note();
      else signal?.addEventListener('abort', note, { once: true });
    },
    async graphOptions(agents) {
      const hitlCapable = interactive;
      const request = req as ServerRequest;
      const policy = () =>
        hitlCapable
          ? {
              toolApprovalStorage: continuation.toolApprovalStorage,
              previewFollow: continuation.previewFollow,
              toolApprovalAllows: resolveRunToolApprovalAllows(
                request.config?.endpoints?.agents?.toolApproval,
                {
                  conversationId: admission!.record.conversationId,
                  toolApprovalAllows: [
                    ...new Set([
                      ...resolveRunToolApprovalAllows(
                        request.config?.endpoints?.agents?.toolApproval,
                        request.resolvedConversation,
                        admission!.record.conversationId,
                      ),
                      ...rememberedTools,
                    ]),
                  ].filter((name) => !asksEachTime || !createsAutomation(name)),
                },
                admission!.record.conversationId,
              ),
            }
          : {};
      /** An interactive run can pause on a skill review; any other run leaves the handler to
       *  refuse writes to skills that need one. */
      const learning = (reviewed?: { decisions: Agents.ToolApprovalResolution[] }) =>
        hitlCapable && agents && continuation.skillLearningDeps
          ? resolveSkillLearningRun({
              req: request,
              agents,
              deps: continuation.skillLearningDeps,
              conversationId: admission?.record.conversationId,
              reviewed,
            })
          : undefined;
      const resolveMode = (stored: unknown, asksOnly = false) =>
        resolveStoredCodeApprovalMode({
          stored,
          asksOnly,
          agents: agents ?? [],
          approvalsEnabled: request.config?.endpoints?.agents?.toolApproval?.enabled !== false,
        });
      /** A run that goes on with an answer was built to wait, and must be built the same again. */
      const toolsAsk =
        hitlCapable &&
        (isToolInputResume(JSON.parse(admission?.record.resume?.resolutionJSON ?? 'null')) ||
          hasAskingTools(agents ?? [], request.config));
      const stored = request.resolvedConversation?.codeApprovalMode;
      if (!admission?.resume) {
        const { getAgentApiKeyById } = continuation;
        const ofPerson =
          hitlCapable &&
          getAgentApiKeyById != null &&
          (await isRunOfPerson(req, { getAgentApiKeyById }));
        /** The key is read only for an agent with a tool that needs the card. */
        asksEachTime =
          !ofPerson &&
          hitlCapable &&
          getAgentApiKeyById != null &&
          resolveRunApproval({
            config: request.config?.endpoints?.agents,
            agents: agents ?? [],
            approvalCard: true,
          }).asks.length > 0 &&
          (await isRunOfOwner(req, { getAgentApiKeyById }, request.config));
        const codeApprovalMode = resolveMode(stored, !ofPerson);
        choices = {
          ...((ofPerson || asksEachTime) && { approvalCard: true }),
          ...(codeApprovalMode && { codeApprovalMode }),
        };
        return {
          hitlCapable,
          ...(toolsAsk && { toolsAsk }),
          skillLearning: learning(),
          ...choices,
          ...policy(),
        };
      }
      const action: Agents.PendingAction & { payload: HumanInterruptPayload } = JSON.parse(
        admission.record.review?.pendingActionJSON ?? 'null',
      );
      if (!action || !agents) throw new Error('Response resume graph is unavailable');
      if (
        action.requestFingerprint !== computeLegacyAgentRequestFingerprint(request.body) ||
        action.requestFingerprintV2 !== computeAgentRequestFingerprint(request.body)
      )
        throw new Error('Response resume graph configuration changed');
      const retained = resolveCheckpointerConfig(
        checkpointerSchema.parse(
          JSON.parse(admission.record.review?.checkpointConfigJSON ?? 'null'),
        ),
      );
      const current = resolveCheckpointerConfig(
        (req as ServerRequest).config?.endpoints?.agents?.checkpointer,
      );
      if (
        retained.type !== 'mongo' ||
        current.type !== retained.type ||
        current.checkpointCollectionName !== retained.checkpointCollectionName ||
        current.checkpointWritesCollectionName !== retained.checkpointWritesCollectionName
      )
        throw new Error('Response checkpoint storage settings changed');
      const reviewedAgents = collectReachableAgents<ReviewAgentNode>(agents);
      assertCodeExecutionApprovalBinding(action.codeExecutionBinding, reviewedAgents);
      const participants = new Set(
        responseParticipantIds(admission.record.agentId, reviewedAgents),
      );
      const retainedParticipants = action.resumeAgentIds;
      if (
        !Array.isArray(retainedParticipants) ||
        retainedParticipants.length === 0 ||
        new Set(retainedParticipants).size !== retainedParticipants.length ||
        participants.size !== retainedParticipants.length ||
        retainedParticipants.some((id) => typeof id !== 'string' || !participants.has(id))
      )
        throw new Error('Response resume participants changed');
      const decision = responseReviewDecisionSchema.parse(
        JSON.parse(admission.record.resume?.decisionJSON ?? 'null'),
      );
      if (decision.actionId !== action.actionId)
        throw new Error('Response reviewed action changed');
      const discovered = action.resumeContext?.discoveredToolNames;
      /** The run goes on with the mode it started with, unless its person chose `ask` since. */
      const codeApprovalMode = resolveMode(
        stored === 'ask' ? stored : action.resumeContext?.startedCodeApprovalMode,
      );
      asksEachTime = action.resumeContext?.[ASKS_EACH_TIME] === true;
      choices = {
        ...(action.resumeContext?.approvalCard === true && { approvalCard: true }),
        ...(codeApprovalMode && { codeApprovalMode }),
      };
      if (
        discovered != null &&
        (!Array.isArray(discovered) || discovered.some((name) => typeof name !== 'string'))
      )
        throw new Error('Response discovered tools are unavailable');
      if (
        decision.decisions?.some((item) => item.decision === 'approve' && item.scope === 'session')
      ) {
        const { record, resume } = admission;
        const job = await continuation.jobs?.getJob(record.responseId);
        if (
          !continuation.addConvoToolApprovalAllows ||
          !enrolledExecution?.ownsSettlement ||
          enrolledExecution.createdAt !== record.generationCreatedAt ||
          !job ||
          job.status !== 'running' ||
          job.createdAt !== record.generationCreatedAt ||
          job.metadata.userId !== record.userId ||
          responseTenantId(job.metadata.tenantId) !== responseTenantId(record.tenantId) ||
          job.metadata.agent_id !== record.agentId ||
          job.metadata.endpoint !== 'responses' ||
          job.metadata.conversationId !== record.conversationId ||
          job.metadata.responseMessageId !== record.responseId ||
          job.metadata.providerExecutionId !== resume.providerExecutionId ||
          job.metadata.providerExecutionStartedId !== resume.providerExecutionId ||
          !job.metadata.providerExecutionOwnerId
        )
          throw new Error('Response remembered approval ownership unavailable');
        const request = req as ServerRequest;
        const persisted = await recordToolApprovalAllows({
          userId: record.userId,
          conversationId: record.conversationId,
          policy: resolveAgentBuilderAllowAlwaysPolicy(request.config?.endpoints?.agents),
          pendingAction: action,
          resolutions: decision.decisions,
          agents: reviewedAgents,
          hookContext: {
            userId: record.userId,
            tenantId: responseTenantId(record.tenantId),
            conversationId: record.conversationId,
            appConfig: request.config,
          },
          pluginHookSource: continuation.pluginHookSource,
          request,
          addConvoToolApprovalAllows: continuation.addConvoToolApprovalAllows,
        });
        rememberedTools = [...new Set([...rememberedTools, ...persisted])];
      }
      return {
        hitlCapable,
        ...(toolsAsk && { toolsAsk }),
        /** A call the user just approved is written as reviewed, as on the chat resume path. */
        skillLearning: learning({ decisions: decision.decisions ?? [] }),
        ...choices,
        ...policy(),
        sessionStartSource: 'resume',
        resumeAction: {
          payload: action.payload,
          questionAgentId: action.questionAgentId,
          pendingQuestions: action.pendingQuestions,
          checkpointId: admission.record.review?.checkpointId,
          checkpointNs: admission.record.review?.checkpointNs,
        },
        /** The output so far is kept with the response; a remote worker is held to the pause. */
        sdkResumeState: {
          content: [],
          steps: [],
          pause: action.payload.type === 'ask_user_question' ? NO_CALLS : action.payload,
        },
        checkpointNamespace: admission.resume.checkpointNamespace,
        ...(Array.isArray(discovered) ? { discoveredToolNames: discovered } : {}),
        reviewedToolApprovals: {
          bindings: action.toolApprovalBindings,
          decisions: decision.decisions ?? [],
        },
      };
    },
    async completeTurn(input, complete) {
      if (!admission || !interactive || !continuation.jobs) return complete();
      if (!input.run.getInterrupt()) return complete();
      const request = req as ServerRequest;
      const config = request.config?.endpoints?.agents;
      const agents = collectReachableAgents<ReviewAgentNode>(input.agents);
      const aliases = getRunMCPToolAliases(input.run);
      const partial = {
        ...composeResponse(input.buildPartial()),
        status: 'in_progress' as const,
        background: true,
        store: true,
      };
      const handedOver = channelTasks()?.filter((task) => task.status === 'complete');
      const paused = await pauseResponseForReview(
        {
          run: input.run,
          execution: input.execution,
          record: admission.record,
          partial,
          visibleOutputTokens: visibleOutputTokens(input.visibleOutputTokens),
          checkpointer: config?.checkpointer,
          turnContextPin: input.turnContextPin,
          channelHandoffs: handedOver,
        },
        {
          storage: admission.storage,
          jobs: continuation.jobs,
          persistUnfinished: async (response) => {
            await input.persistence.saveConversation();
            await input.persistence.saveInput();
            await input.persistence.saveOutput(response);
          },
          prepareStopped: input.persistence.prepareStopped,
          buildAction: async (interrupt) => {
            const payload =
              interrupt.payload.type === 'tool_approval'
                ? markToolApprovalAllowAlways(
                    markNativeCodeToolApprovalRequests(interrupt.payload, agents),
                    {
                      policy: resolveAgentBuilderAllowAlwaysPolicy(config),
                      agents,
                      aliases,
                      storedTools: resolveRunToolApprovalAllows(
                        config?.toolApproval,
                        request.resolvedConversation,
                        admission.record.conversationId,
                      ),
                      hookContext: {
                        userId: admission.record.userId,
                        tenantId: responseTenantId(admission.record.tenantId),
                        conversationId: admission.record.conversationId,
                        appConfig: request.config,
                      },
                      pluginHookSource: continuation.pluginHookSource,
                      asksEveryUse: (names) => asksEachTime && names.some(createsAutomation),
                    },
                  )
                : interrupt.payload;
            return captureRunPendingAction({
              run: input.run,
              payload,
              agents,
              resumeAgentIds: responseParticipantIds(admission.record.agentId, agents),
              aliases,
              context: {
                streamId: admission.record.responseId,
                responseMessageId: admission.record.responseId,
                conversationId: admission.record.conversationId,
                threadId: admission.record.conversationId,
                runId: interrupt.checkpointNs ?? admission.record.responseId,
                interruptId: interrupt.interruptId,
                ttlMs: getApprovalTtlMs(config?.checkpointer),
                projectContextKey: getChatProjectContextKey(request.chatProjectContext),
                requestFingerprint: computeLegacyAgentRequestFingerprint(request.body),
                requestFingerprintV2: computeAgentRequestFingerprint(request.body),
                resumeContext: {
                  ...pickResumeContext(request.body, request.reasoningOverrideBase),
                  approvalCard: choices.approvalCard,
                  [ASKS_EACH_TIME]: asksEachTime,
                  /** Not `codeApprovalMode`: that one is copied from the body, which is the caller's. */
                  startedCodeApprovalMode: choices.codeApprovalMode,
                  discoveredToolNames: getRunDiscoveredTools(input.run),
                  authoredSkills: captureAuthoredSkills(toolHandler),
                  responseParentMessageId,
                  responseHadInstructions,
                  fileIds: heldFiles,
                },
                heldCredits: readChatTurnState(request).heldCredits,
              },
            });
          },
        },
      );
      if (!paused && !input.execution.signal.aborted)
        throw new Error('Response interrupt could not be retained');
      return undefined;
    },
    pausedSkills() {
      const content = previous()?.output.flatMap((item) =>
        item.type === 'function_call'
          ? [{ type: 'tool_call', tool_call: { name: item.name, args: item.arguments } }]
          : [],
      );
      return content ? [...extractInvokedSkillsFromPayload([{ role: 'assistant', content }])] : [];
    },
    pausedContextMeta: () => previous()?.[responseContextMeta],
    keepAuthoredSkills(handler) {
      toolHandler = handler;
      if (!admission?.resume) return;
      const action: Agents.PendingAction = JSON.parse(
        admission.record.review?.pendingActionJSON ?? 'null',
      );
      const authored = action?.resumeContext?.authoredSkills;
      if (Array.isArray(authored)) restoreAuthoredSkills(handler, authored);
    },
    async holdFiles(found, read) {
      const review = admission?.resume && admission.record.review;
      const paused = readPausedFiles(JSON.parse(review?.pendingActionJSON ?? 'null')) ?? [];
      heldFiles = [...new Set([...paused, ...found])];
      const missing = paused.filter((id) => !found.includes(id));
      if (missing.length && (await read(missing)).length < missing.length)
        throw new FileInputError('File not found.', 404);
    },
    checkpointInstructions: (present) => (responseHadInstructions ??= present),
    graphMessages: (messages) => (admission?.resume ? [] : messages),
    async processRun(run, input, config, options) {
      if (handoffs) outcome = run.getHandoffOutcome?.bind(run);
      if (!admission?.resume) {
        if (!admission || !interactive || !continuation.jobs)
          return run.processStream(input, config, options);
        const record = admission.record;
        const job = await continuation.jobs.getJob(record.responseId);
        const namespace = job?.metadata.checkpointNamespace;
        if (
          !job ||
          job.status !== 'running' ||
          job.createdAt !== record.generationCreatedAt ||
          job.metadata.userId !== record.userId ||
          responseTenantId(job.metadata.tenantId) !== responseTenantId(record.tenantId) ||
          job.metadata.agent_id !== record.agentId ||
          job.metadata.endpoint !== 'responses' ||
          job.metadata.responseMessageId !== record.responseId ||
          job.metadata.conversationId !== record.conversationId ||
          !namespace?.startsWith(checkpointOwnerNamespacePrefix(record.userId, record.tenantId))
        )
          throw new Error('Response checkpoint enrollment identity unavailable');
        const settings = resolveCheckpointerConfig(
          (req as ServerRequest).config?.endpoints?.agents?.checkpointer,
        );
        if (settings.type !== 'mongo')
          throw new Error('Response interrupt requires durable checkpoint storage');
        checkpoint = {
          checkpointNamespace: namespace,
          checkpointConfigJSON: JSON.stringify({
            type: settings.type,
            ttl: settings.ttlSeconds,
            checkpointCollectionName: settings.checkpointCollectionName,
            checkpointWritesCollectionName: settings.checkpointWritesCollectionName,
          }),
        };
        if (!continuation.jobs?.updateMetadata)
          throw new Error('Response checkpoint cleanup persistence unavailable');
        await continuation.jobs.updateMetadata(
          record.responseId,
          {
            responseCheckpointConfigJSON: checkpoint.checkpointConfigJSON,
          },
          job.createdAt,
        );
        return run.processStream(
          input,
          {
            ...config,
            configurable: {
              ...config.configurable,
              thread_id: record.conversationId,
              [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace,
            },
          },
          options,
        );
      }
      const { record, resume } = admission;
      if (
        record.resume?.intentId !== resume.intentId ||
        !record.review?.checkpointId ||
        record.review.checkpointNs == null
      )
        throw new Error('Response resume checkpoint identity unavailable');
      const resolution: unknown = JSON.parse(record.resume.resolutionJSON);
      return run.resume(
        resolution,
        {
          ...config,
          configurable: {
            ...config.configurable,
            thread_id: record.conversationId,
            checkpoint_id: record.review.checkpointId,
            checkpoint_ns: record.review.checkpointNs,
            [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: resume.checkpointNamespace,
          },
        },
        options,
      );
    },
    failed: (response, error) =>
      failedResponse(response, stoppedOutput(response.output), describeEnd(error)),
    answerPreview(execution) {
      const jobs = continuation.jobs;
      if (!admission || !jobs?.updateMetadata) return;
      const intervalMs = previewInterval(admission.record.requestKey, agentsConfig);
      if (intervalMs == null) return;
      const prior = previous();
      const { responseId, requestKey } = admission.record;
      // A client of another system reads the answer only, never what the run does for it.
      const textOnly = requestKey.startsWith(A2A_TASK_PREFIX);
      if (!textOnly && agentsConfig?.channels?.preview?.taskDisplayMode !== 'off') {
        handoffs ??= createHandoffTitles(admission.record, continuation.getRemoteAgentNames);
      }
      return createAnswerPreview({
        intervalMs,
        handoffName: handoffs?.name,
        prefix: prior ? responseOutputText(prior) : '',
        write: async (preview, previewLength, previewActivity, previewTasks) => {
          await jobs.updateMetadata?.(
            responseId,
            textOnly
              ? { preview, previewLength }
              : { preview, previewLength, previewActivity, previewTasks },
            execution.createdAt,
          );
        },
      });
    },
    toolContext: (execution) =>
      admission
        ? { streamId: admission.record.responseId, jobCreatedAt: execution.createdAt }
        : { streamId: null },
    background: admission != null,
    acceptedAt: admission?.record.createdAt,
    responseId:
      admission?.record.responseId ?? (continuation.generateResponseId ?? generateResponseId)(),
    connection: admission
      ? undefined
      : {
          isClosed: () => res.destroyed === true && res.writableEnded !== true,
          onClose: (listener: () => void) => {
            const close = () => {
              if (res.writableEnded !== true) listener();
            };
            res.once('close', close);
            return () => {
              res.off('close', close);
            };
          },
        },
    hooks,
    async resolveContinuation(envelope: ResponsesRunEnvelope) {
      if (!admission)
        return (
          storedToolContinuationReference(
            req,
            envelope.principal,
            envelope.payload.previous_response_id,
          ) ??
          resolveResponseContinuation(
            envelope.payload.previous_response_id,
            envelope.principal.userId,
            continuation,
          )
        );
      const record = admission.record;
      if (
        envelope.principal.userId !== record.userId ||
        responseTenantId(envelope.principal.tenantId) !== responseTenantId(record.tenantId) ||
        envelope.payload.model !== record.agentId
      )
        throw new Error('Background response principal changed');
      const { conversationId, parentMessageId, ownBranch } = record;
      return { conversationId, parentMessageId, ownBranch };
    },
  };
}
