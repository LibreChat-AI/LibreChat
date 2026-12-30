import {
  Constants,
  CHANNEL_RUN_TASK_STATUSES,
  scheduleMCPOutcomeSchema,
  isScheduleMCPAuthorizationFailure,
} from 'librechat-data-provider';
import type { ChannelRunLiveTask, ChannelRunTaskStatus } from 'librechat-data-provider';
import type { JobMetadataPatch, SerializableJobData } from './interfaces/IJobStore';
import type { GenerationJobMetadata, PdfImageLimitFile } from '~/types';
import { parseScheduleMCPCompletion } from '~/schedules/authorization/continuation';
import { parseRunTrigger } from '~/agents/authority/trigger';

/**
 * Whether a job read from the store is the generation a caller recorded: same owner, same tenant
 * (an empty tenant is none) and the same `createdAt`, so a replaced stream is never taken for it.
 */
export function ownsGeneration(
  job: { createdAt: number; metadata: Pick<GenerationJobMetadata, 'userId' | 'tenantId'> },
  owner: { userId: string; tenantId?: string | null; createdAt: number },
): boolean {
  return (
    job.createdAt === owner.createdAt &&
    job.metadata.userId === owner.userId &&
    (job.metadata.tenantId || undefined) === (owner.tenantId || undefined)
  );
}

const validTaskStatuses = new Set<string>(CHANNEL_RUN_TASK_STATUSES);

/** Validates and bounds live preview task metadata read from memory or Redis. */
export function parsePreviewTasks(raw: unknown): ChannelRunLiveTask[] | undefined {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(parsed)) return undefined;
  const tasks: ChannelRunLiveTask[] = [];
  for (const item of parsed.slice(-20)) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      !record.id ||
      record.id.length > 64 ||
      typeof record.name !== 'string' ||
      !record.name ||
      record.name.length > 160 ||
      typeof record.status !== 'string' ||
      !validTaskStatuses.has(record.status)
    )
      continue;
    tasks.push({
      id: record.id,
      name: record.name,
      status: record.status as ChannelRunTaskStatus,
    });
  }
  return tasks.length ? tasks : undefined;
}

function parseJsonArray(raw: unknown): unknown[] | undefined {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return Array.isArray(parsed) ? parsed : undefined;
}

/** Validates and normalizes OpenAI PDF page-image limit metadata from memory or Redis. */
export function parsePdfImageLimit(raw: unknown): PdfImageLimitFile[] | undefined {
  const list = parseJsonArray(raw);
  if (!list) return undefined;
  const files: PdfImageLimitFile[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const { file_id, filename } = item as { file_id?: unknown; filename?: unknown };
    if (typeof filename !== 'string' || !filename.trim()) continue;
    files.push(typeof file_id === 'string' && file_id ? { file_id, filename } : { filename });
  }
  return files.length ? files : undefined;
}

/** Validates and bounds branch-noted PDF image-limit keys read from memory or Redis. */
export function parsePdfImageLimitNoted(raw: unknown): string[] | undefined {
  const list = parseJsonArray(raw);
  if (!list) return undefined;
  const keys = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim() || item.length > 512) continue;
    keys.add(item);
    if (keys.size >= 200) break;
  }
  return keys.size ? [...keys] : undefined;
}

/** Trusted persisted capability, not an endpoint or caller-body inference. */
export function parseTerminalPersistenceOwner(value: unknown): 'external' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'external') throw new Error('terminal_persistence_owner_invalid');
  return value;
}

type ChildThreadMarkers = Pick<SerializableJobData, 'agentEventBindingId' | 'subagentTaskId'>;

/**
 * A job the subagent task store runs for a background child. The store owns its terminal
 * state, so a route that would end or steer the job hands off to the store instead.
 */
export function isBackgroundChildJob(job: Pick<SerializableJobData, 'subagentTaskId'>): boolean {
  return job.subagentTaskId != null && job.subagentTaskId !== '';
}

/**
 * A job whose stream is a subagent child thread: a background child's, or an event-bound
 * child's, since an event binding always targets a reserved child thread. Child threads are
 * not listed conversations: a client has no row to mark for them and no record to load.
 */
export function isChildThreadJob(job: ChildThreadMarkers): boolean {
  return (
    isBackgroundChildJob(job) || (job.agentEventBindingId != null && job.agentEventBindingId !== '')
  );
}

/** A job a client can show as a running chat. */
export function isListedChatJob(job: ChildThreadMarkers): boolean {
  return !isChildThreadJob(job);
}

/** The acknowledgement carries the reply ID already reserved for this generation. */
export function buildGenerationStartedResponse(input: {
  streamId: string;
  conversationId: string;
  generationCreatedAt: number;
  responseMessageId: string;
  parentMessageId?: string;
}): typeof input & { status: 'started' } {
  return { ...input, status: 'started' };
}

/** What a reply that ended early says about its end. `stopped`: a person stopped the run. */
export function partialAssistantFields(
  job: Pick<SerializableJobData, 'assistantBatch'> | null | undefined,
  stopped = false,
): { finish_reason?: string } {
  if (job?.assistantBatch === true) {
    return { finish_reason: String(Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON) };
  }
  return stopped ? { finish_reason: String(Constants.CANCELLED_FINISH_REASON) } : {};
}

export function sanitizeJobMetadata(metadata: Partial<GenerationJobMetadata>): JobMetadataPatch {
  const patch: JobMetadataPatch = {};
  if (metadata.assistantProtected === true) patch.assistantProtected = true;
  if (metadata.sessionBudgetExecutionId)
    patch.sessionBudgetExecutionId = metadata.sessionBudgetExecutionId;
  if (metadata.sessionMessageCapable === true) patch.sessionMessageCapable = true;
  if (metadata.assistantBatch === true) patch.assistantBatch = true;
  if (metadata.assistantPolicyDigest != null)
    patch.assistantPolicyDigest = metadata.assistantPolicyDigest;
  if (metadata.terminalPersistenceOwner !== undefined)
    patch.terminalPersistenceOwner = parseTerminalPersistenceOwner(
      metadata.terminalPersistenceOwner,
    );
  if (metadata.responseCheckpointConfigJSON !== undefined)
    patch.responseCheckpointConfigJSON = metadata.responseCheckpointConfigJSON;
  if (metadata.preview !== undefined) patch.preview = metadata.preview;
  if (metadata.previewLength !== undefined) patch.previewLength = metadata.previewLength;
  if (metadata.previewActivity !== undefined) patch.previewActivity = metadata.previewActivity;
  if (metadata.a2aAnswers !== undefined) patch.a2aAnswers = metadata.a2aAnswers;
  if (metadata.runTicketId !== undefined) patch.runTicketId = metadata.runTicketId;
  if (metadata.writesChat === true) patch.writesChat = true;
  if (metadata.previewTasks !== undefined) {
    const valid = parsePreviewTasks(metadata.previewTasks);
    if (valid) patch.previewTasks = valid;
  }
  if (metadata.responseMessageId) {
    patch.responseMessageId = metadata.responseMessageId;
  }
  if (metadata.isRegenerate !== undefined) {
    patch.isRegenerate = metadata.isRegenerate;
  }
  if (metadata.compact !== undefined) {
    patch.compact = metadata.compact;
  }
  if (metadata.mcpRequestBody) {
    patch.mcpRequestBody = metadata.mcpRequestBody;
  }
  if (metadata.eventProject) patch.eventProject = metadata.eventProject;
  if (metadata.ephemeralRun) patch.ephemeralRun = metadata.ephemeralRun;
  if (metadata.codeApprovalMode) patch.codeApprovalMode = metadata.codeApprovalMode;
  if (metadata.codeApprovalModeSentAt != null)
    patch.codeApprovalModeSentAt = metadata.codeApprovalModeSentAt;
  if (metadata.sender) {
    patch.sender = metadata.sender;
  }
  if (metadata.conversationId) {
    patch.conversationId = metadata.conversationId;
  }
  if (metadata.userMessage) {
    patch.userMessage = metadata.userMessage;
  }
  if (metadata.endpoint) {
    patch.endpoint = metadata.endpoint;
  }
  if (metadata.iconURL) {
    patch.iconURL = metadata.iconURL;
  }
  if (metadata.model) {
    patch.model = metadata.model;
  }
  if (metadata.agent_id) {
    patch.agent_id = metadata.agent_id;
  }
  if (metadata.isNewConversation !== undefined) {
    patch.isNewConversation = metadata.isNewConversation;
  }
  if (metadata.isTemporary !== undefined) {
    patch.isTemporary = metadata.isTemporary;
  }
  if (metadata.messageHistoryRevision)
    patch.messageHistoryRevision = metadata.messageHistoryRevision;
  if (metadata.conversationCreatedAt) {
    patch.conversationCreatedAt = metadata.conversationCreatedAt;
  }
  if (metadata.retentionExpiresAt !== undefined) {
    patch.retentionExpiresAt = metadata.retentionExpiresAt;
  }
  if (metadata.agentEventDeliveryKey) {
    patch.agentEventDeliveryKey = metadata.agentEventDeliveryKey;
  }
  if (metadata.agentEventInvocationKey) {
    patch.agentEventInvocationKey = metadata.agentEventInvocationKey;
  }
  if (metadata.agentEventInvocationGenerationCreatedAt !== undefined) {
    patch.agentEventInvocationGenerationCreatedAt =
      metadata.agentEventInvocationGenerationCreatedAt;
  }
  if (metadata.agentEventDetachedActionProducerRequired !== undefined) {
    patch.agentEventDetachedActionProducerRequired =
      metadata.agentEventDetachedActionProducerRequired;
  }
  if (metadata.agentEventDetachedTerminalEvidence) {
    patch.agentEventDetachedTerminalEvidence = metadata.agentEventDetachedTerminalEvidence;
  }
  if (metadata.agentEventBindingId) {
    patch.agentEventBindingId = metadata.agentEventBindingId;
  }
  if (metadata.subagentTaskId) {
    patch.subagentTaskId = metadata.subagentTaskId;
  }
  if (metadata.subagentParentConversationId) {
    patch.subagentParentConversationId = metadata.subagentParentConversationId;
  }
  if (metadata.agentEventExpectedAction) {
    patch.agentEventExpectedAction = metadata.agentEventExpectedAction;
  }
  if (metadata.agentEventSuspension) {
    patch.agentEventSuspension = metadata.agentEventSuspension;
  }
  if (metadata.agentEventLegacyTurnToken) {
    patch.agentEventLegacyTurnToken = metadata.agentEventLegacyTurnToken;
  }
  if (metadata.trigger !== undefined) {
    const trigger = parseRunTrigger(metadata.trigger);
    if (trigger) patch.trigger = trigger;
  }
  if (metadata.scheduleMCPCompletion !== undefined) {
    patch.scheduleMCPCompletion = parseScheduleMCPCompletion(metadata.scheduleMCPCompletion);
  }
  if (metadata.scheduleId) {
    patch.scheduleId = metadata.scheduleId;
  }
  if (metadata.scheduledFor) {
    patch.scheduledFor = metadata.scheduledFor;
  }
  if (metadata.fixedScheduleToken && metadata.scheduleId && metadata.scheduledFor) {
    patch.fixedScheduleToken = metadata.fixedScheduleToken;
  }
  if (metadata.scheduleConfigRevision !== undefined) {
    patch.scheduleConfigRevision = metadata.scheduleConfigRevision;
  }
  if (metadata.scheduleManual !== undefined) {
    patch.scheduleManual = metadata.scheduleManual;
  }
  if (metadata.scheduleOutcome !== undefined) {
    patch.scheduleOutcome = metadata.scheduleOutcome;
  }
  if (metadata.scheduleOutcomeError !== undefined) {
    patch.scheduleOutcomeError = metadata.scheduleOutcomeError;
  }
  if (metadata.scheduleMCPFailure !== undefined) {
    const failure = scheduleMCPOutcomeSchema.safeParse(metadata.scheduleMCPFailure);
    if (failure.success && isScheduleMCPAuthorizationFailure(failure.data))
      patch.scheduleMCPFailure = failure.data;
  }
  if (metadata.preserveForScheduleReconcile !== undefined) {
    patch.preserveForScheduleReconcile = metadata.preserveForScheduleReconcile;
  }
  if (metadata.promptTokens !== undefined) {
    patch.promptTokens = metadata.promptTokens;
  }
  if (metadata.preemptCapable !== undefined) {
    patch.preemptCapable = metadata.preemptCapable;
  }
  if (metadata.steerQuotesCapable !== undefined) {
    patch.steerQuotesCapable = metadata.steerQuotesCapable;
  }
  if (metadata.generationProtocolVersion === 1 || metadata.generationProtocolVersion === 2) {
    patch.generationProtocolVersion = metadata.generationProtocolVersion;
  }
  if (metadata.discoveredTools) {
    patch.discoveredTools = metadata.discoveredTools;
  }
  if (metadata.authoredSkills) {
    patch.authoredSkills = metadata.authoredSkills;
  }
  if (metadata.activityPhaseSnapshot) {
    patch.activityPhaseSnapshot = metadata.activityPhaseSnapshot;
  }
  if (metadata.compactionSemanticIndex) {
    patch.compactionSemanticIndex = metadata.compactionSemanticIndex;
  }
  if (metadata.contextMeta) {
    patch.contextMeta = metadata.contextMeta;
  }
  const pdfImageLimit = parsePdfImageLimit(metadata.pdfImageLimit);
  if (pdfImageLimit) {
    patch.pdfImageLimit = pdfImageLimit;
  }
  const pdfImageLimitNoted = parsePdfImageLimitNoted(metadata.pdfImageLimitNoted);
  if (pdfImageLimitNoted) {
    patch.pdfImageLimitNoted = pdfImageLimitNoted;
  }
  return patch;
}
