import type {
  Agents,
  CodeApprovalMode,
  ChannelRunActivity,
  ChannelRunLiveTask,
  UserSubmittedMessageFieldPath,
} from 'librechat-data-provider';
import type {
  IAgentEventActorContextMeta,
  AgentQueuedTurnEphemeralRun,
  ICompactionSemanticIndexProjection,
} from '@librechat/data-schemas';
import type { ScheduleMCPOutcome, ScheduledMCPIdentity } from 'librechat-data-provider';
import type { EventEmitter } from 'events';
import type {
  AgentEventDetachedTerminalEvidence,
  AgentEventSuspensionProjection,
  AgentTriggerExpectedAction,
} from '../agents/triggers/types';
import type { ActivityPhaseSnapshot } from '~/agents/activityPhases/runtime';
import type { EarlyBufferOverflowState } from './earlyBufferRecovery';
import type { ResolvedAskUserQuestion } from '../agents/hitl/resume';
import type { ErrorTurnSnapshot } from '~/conversations/announce';
import type { TurnContextPin } from '~/agents/turnContext/pin';
import type { AuthoredSkillBinding } from '~/agents/authored';
import type { CreatedEvent, ServerSentEvent } from './events';
import type { RunTrigger } from '~/agents/authority/trigger';
import type { MCPRuntimeRequestBody } from '../mcp/types';

/** An OpenAI PDF longer than 150 pages noted on a reply and preserved across HITL pause/resume. */
export interface PdfImageLimitFile {
  file_id?: string;
  filename: string;
}

/** The insert intent only. Owner, tenant, agent, and subscription come from the same job. */
export interface EventProjectBinding {
  id: string | null;
  conversationId: string;
  revision: number;
}

export interface GenerationJobMetadata {
  userId: string;
  tenantId?: string;
  conversationId?: string;
  /** Immutable per-generation saver scope. LangGraph's root `checkpoint_ns`
   * remains empty; the checkpointer adapter maps this scope into storage. */
  checkpointNamespace?: string;
  /** Server-pinned saver settings retained for expired background-response cleanup. */
  responseCheckpointConfigJSON?: string;
  /** The start of the answer written so far, for a channel that shows it while the run works. */
  preview?: string;
  /** The full length of that answer so far; `preview` may hold only its start. */
  previewLength?: number;
  /** What the run is doing, for a channel that says so before there is text to show. */
  previewActivity?: ChannelRunActivity;
  /** Safe live tool-step names and states for native task_update/plan_update stream chunks. */
  previewTasks?: ChannelRunLiveTask[];
  /** The messages of an A2A client that answered a question, so that a repeat answers no other. */
  a2aAnswers?: string;
  /** The ticket this run was handed over with, ended for it if its process dies. */
  runTicketId?: string;
  /** The run has a stream of its own and writes its answer into the chat it names. */
  writesChat?: true;
  /** Immutable generation protocol. Missing on legacy records means v1. */
  sessionBudgetExecutionId?: string;
  sessionMessageCapable?: true;
  generationProtocolVersion?: 1 | 2;
  earlyBufferOverflow?: EarlyBufferOverflowState;
  /** User message data for rebuilding submission on reconnect */
  userMessage?: Agents.UserMessageMeta;
  /** Response message ID for tracking */
  responseMessageId?: string;
  /** Whether this generation replaces an existing assistant branch. */
  isRegenerate?: boolean;
  /** Whether this generation is a manual context compaction; the abort paths
   * read it to stamp the stopped row with the compaction's identity. */
  compact?: boolean;
  /** Exact normalized MCP placeholder identity for this turn. Persisted so HITL
   * resume does not reconstruct a different parent or overridden conversation. */
  mcpRequestBody?: MCPRuntimeRequestBody;
  /** A model-only run's settings and tool toggles, which a turn queued or
   * promoted behind it replays. */
  ephemeralRun?: AgentQueuedTurnEphemeralRun;
  /** The code approval mode the run was started or last resumed under, reported to a client
   * that attaches to it. Absent on jobs an older replica started. */
  codeApprovalMode?: CodeApprovalMode;
  /** Epoch ms that mode was sent, only on the run of a message its owner queued. */
  codeApprovalModeSentAt?: number;
  /** Authorized first insert for a subscription delivery, absent on legacy jobs. */
  eventProject?: EventProjectBinding;
  /** Exact assistant-message fields authored by the user during this running job. */
  userSubmittedPaths?: string[];
  /** Exact HITL message-filter fields embedded at those assistant-message paths. */
  userSubmittedMessageFieldPaths?: UserSubmittedMessageFieldPath[];
  /** Sender label for the response (e.g., "GPT-4.1", "Claude") */
  sender?: string;
  /** Endpoint identifier for abort handling */
  endpoint?: string;
  /** Icon URL for UI display */
  iconURL?: string;
  /** Model name for token tracking */
  model?: string;
  /** Prompt token count for abort token spending */
  promptTokens?: number;
  /** Agent that initiated the run; a HITL resume verifies it rebuilds the same agent. */
  agent_id?: string;
  /** Server-established first turn, permitting recovery before history is persisted. */
  isNewConversation?: boolean;
  /** Whether the originating turn was a temporary chat; a HITL resume keeps it so. */
  isTemporary?: boolean;
  /** Original server-authenticated retention deadline, serialized across replicas. */
  retentionExpiresAt?: string;
  messageHistoryRevision?: string;
  /** Exact prompt-time anchor of the originating turn, retained across a HITL pause. */
  conversationCreatedAt?: string;
  /** Exact durable delivery whose accepted continuation created this generation. */
  agentEventDeliveryKey?: string;
  /** Original actor invocation when the current mailbox delivery is an internal completion. */
  agentEventInvocationKey?: string;
  /** Original actor invocation generation retained across completion HITL resumes. */
  agentEventInvocationGenerationCreatedAt?: number;
  /** This generation must resume on a durable detached-action producer. */
  agentEventDetachedActionProducerRequired?: boolean;
  /** Durable retry payload captured before detached terminal evidence reaches Mongo. */
  agentEventDetachedTerminalEvidence?: AgentEventDetachedTerminalEvidence;
  /** Trusted actor binding copied from the authenticated delivery envelope. */
  agentEventBindingId?: string;
  /** The background subagent task this generation streams; set only by the task store. */
  subagentTaskId?: string;
  /** The conversation that dispatched that task. */
  subagentParentConversationId?: string;
  /** Optional action evidence contract declared by the authenticated event source. */
  agentEventExpectedAction?: AgentTriggerExpectedAction;
  /** Versioned pointer to the canonical signed suspension stored on the Conversation. */
  agentEventSuspension?: AgentEventSuspensionProjection;
  /** Exact durable legacy-turn fence carried across a HITL pause/resume. */
  agentEventLegacyTurnToken?: string;
  /** The trigger that started this run: who it acts for and the delivery that carried it.
   * Taken only from the context the server built for a verified trigger request, so a
   * resumed run acts for the same subject. Absent on an untriggered run and on a job saved
   * before it was recorded. */
  trigger?: RunTrigger;
  /** Trusted scheduled-occurrence identity. These fields are accepted only from a
   * verified agent-trigger request and let pause/resume/reconciliation keep the
   * occurrence attached to the exact generation that owns it. */
  scheduleId?: string;
  scheduledFor?: string;
  /** Server-only authority for this occurrence’s fixed destination. */
  fixedScheduleToken?: string;
  scheduleConfigRevision?: number;
  scheduleManual?: boolean;
  /** Original schedule root for a legacy completion, never occurrence bookkeeping. */
  scheduleMCPCompletion?: ScheduledMCPIdentity;
  /** Intended terminal classification retained when Mongo outcome persistence
   * fails. The scheduler reconciler consumes this evidence before clearing the job. */
  scheduleOutcome?: 'success' | 'error' | 'interrupted' | 'skipped_balance';
  scheduleOutcomeError?: string;
  /** Safe invocation denial retained until schedule settlement, never tool arguments. */
  scheduleMCPFailure?: ScheduleMCPOutcome;
  /** Prevent normal terminal cleanup until schedule reconciliation has consumed
   * the retained outcome evidence. */
  preserveForScheduleReconcile?: boolean;
  /**
   * Deferred-tool names discovered (via `tool_search`) before a HITL pause. A resume
   * replays these into `createRun` because the rebuilt graph uses `messages: []`, so
   * without them the rebuilt model would lose the discovered tool schemas.
   */
  discoveredTools?: string[];
  authoredSkills?: AuthoredSkillBinding[];
  /**
   * Skills the paused turn's branch had invoked before it, by name. A resume primes their
   * files again (with the paused turn's own) without reading the conversation.
   */
  invokedSkills?: string[];
  /** Bounded collector state for continuing a phase across HITL resume. */
  activityPhaseSnapshot?: ActivityPhaseSnapshot;
  /** Exact bounded compaction guidance captured atomically with a HITL pause. */
  compactionSemanticIndex?: ICompactionSemanticIndexProjection;
  /** The paused turn's context anchor (`promptCache.stableContext`), so the resume renders the same system prompt. */
  turnContextPin?: TurnContextPin;
  /** Calibration and fading state captured atomically with a HITL pause, so a resume seeds its rebuilt pruner from the same tier. */
  contextMeta?: IAgentEventActorContextMeta;
  /** OpenAI PDFs over 150 pages noted before a HITL pause, restored onto the resumed client. */
  pdfImageLimit?: PdfImageLimitFile[];
  /** Branch ancestor PDF keys already noted before this turn, kept across HITL pause/resume. */
  pdfImageLimitNoted?: string[];
  /** This generation requires an assistant output policy even after reattachment. */
  assistantProtected?: true;
  /** Partial output from this generation is display-only. */
  assistantBatch?: true;
  /** Digest of the policy that approved this generation’s streamed prefixes. */
  assistantPolicyDigest?: string;
  /** See `SerializableJobData.preemptCapable`. */
  preemptCapable?: boolean;
  /** See `SerializableJobData.steerQuotesCapable`. */
  steerQuotesCapable?: boolean;
  /** See `SerializableJobData.steerQuotesExecutionId`. */
  steerQuotesExecutionId?: string;
  /** Exact provider segment whose completion gates destructive user cleanup. */
  providerExecutionId?: string;
  /** Exact provider owner that crossed its start fence. */
  providerExecutionStartedId?: string;
  /** Private receipt for the exact request that won this segment's start CAS. */
  providerExecutionOwnerId?: string;
  /** False only while that exact provider segment can still mutate user data. */
  providerDrained?: boolean;
  /** Terminal close has atomically stopped new steer acceptance, even if the
   * final status CAS has not yet run. */
  steersClosed?: boolean;
  /** Stable start-submission identity. Duplicate POSTs compare this with their
   * claim before attaching to a conversation-scoped stream. */
  idempotencyClientRequestId?: string;
  /** Normal FINAL publication is waiting on required durable abort work. */
  terminalPersistencePending?: boolean;
  /** Server-enrolled external journal owns final publication and barrier release. */
  terminalPersistenceOwner?: 'external';
  terminalHostActionPending?: boolean;
  terminalPersistenceStartedAt?: number;
  /** Set when the job is paused for human review (status === 'requires_action') */
  pendingAction?: Agents.PendingAction;
  /** Server-only paused remote A2A tasks retained so Stop or expiry can cancel them. */
  a2aPausedTasks?: Agents.PendingAction['a2aPausedTasks'];
  /** Accepted ask-user answer retained until this generation terminalizes. */
  resolvedAskUserQuestions?: ResolvedAskUserQuestion[];
}

export type GenerationJobStatus = 'running' | 'complete' | 'error' | 'aborted' | 'requires_action';

export interface GenerationJob {
  streamId: string;
  emitter: EventEmitter;
  status: GenerationJobStatus;
  createdAt: number;
  completedAt?: number;
  abortController: AbortController;
  error?: string;
  metadata: GenerationJobMetadata;
  readyPromise: Promise<void>;
  resolveReady: () => void;
  /** Final event when job completes */
  finalEvent?: ServerSentEvent;
  /** Flag to indicate if a sync event was already sent (prevent duplicate replays) */
  syncSent?: boolean;
}

export type ContentPart = Agents.ContentPart;
export type ResumeState = Agents.ResumeState;

export type ChunkHandler = (event: ServerSentEvent) => void;
export type DoneHandler = (event: ServerSentEvent) => void;
export type ErrorHandler = (error: string, conversation?: ErrorTurnSnapshot) => void;
export type UnsubscribeFn = () => void;

/** Active event-stream subscription. */
export interface StreamSubscription {
  unsubscribe: UnsubscribeFn;
}

/** Resume subscription whose live delivery starts after the caller writes its sync frame. */
export interface ResumeSubscription extends StreamSubscription {
  activate: () => void;
}

/** Options for subscribing to a job event stream */
export interface SubscribeOptions {
  /**
   * When true, skips replaying the earlyEventBuffer.
   * Use for resume connections after a sync event has been sent.
   */
  skipBufferReplay?: boolean;
  /** Cancels attachment work when the HTTP client disconnects. */
  signal?: AbortSignal;
  /** Exact generation epoch the caller intends to observe. Conversation ids
   * are reused by later turns, so a stale client must never attach to a
   * replacement job that now occupies the same stream id. */
  expectedCreatedAt?: number;
  /**
   * Handles inline durable replay when an initial cross-replica subscription
   * observes durable events that this replica cannot replay locally. Returning
   * the activated subscription keeps the initial HTTP stream alive instead of
   * tearing it down to force a reconnect.
   */
  onInitialReplay?: (
    replay: SubscribeWithResumeResult,
  ) => SubscribeWithResumeResult['subscription'];
}

/** Result of an atomic subscribe-with-resume operation */
export interface SubscribeWithResumeResult {
  subscription: ResumeSubscription | null;
  resumeState: ResumeState | null;
  /**
   * Events the snapshot does not hold, in order: the attachments the run has already sent, then
   * events that arrived between the resume snapshot and the subscribe call.
   * In-memory mode: those are captured as they are emitted (only place they exist).
   * Redis mode: only approval, steer and label changes — chunks are persisted to the store and
   * appear in aggregatedContent.
   */
  pendingEvents: ServerSentEvent[];
  /**
   * Synthetic `created` frame for an initial cross-replica attachment whose
   * owning replica already emitted `created` before this replica subscribed.
   */
  createdEvent?: CreatedEvent;
}
