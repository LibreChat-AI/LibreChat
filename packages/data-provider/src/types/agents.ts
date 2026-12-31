/* eslint-disable @typescript-eslint/no-namespace */
import { z } from 'zod';
import type {
  TPlugin,
  TAttachment,
  MemoryScope,
  MemoryAccess,
  SkillsScope,
  AgentProvider,
  TMessageTrigger,
} from '../schemas';
import type { TPromptGroupSource, NativePromptSelection, LangfusePromptSelection } from '../types';
import type { FunctionTool, AgentToolOptions, ToolApprovalGrantBinding } from './tools';
import type { TTokenUsageEvent, TContextUsageEvent, TPendingSteer } from './runs';
import type { StatefulCodeEnvironment } from '../stateful-code';
import type { ToolInputForm, ToolInputAnswer } from '../input';
import type { DispatchedToolCall } from '../toolDispatch';
import type { SummaryContentPart } from './content';
import type { TSkillLearningStamp } from './skills';
import type { TImageEdit } from '../imageEdit';
import type { ToolCause } from './usage';
import type { TFile } from './files';
import { StepTypes, ContentTypes, ToolCallTypes } from './runs';
import { ArtifactModes } from '../artifacts';
import { EToolResources } from './tools';
export {
  STATEFUL_CODE_ENVIRONMENTS,
  resolveStatefulCodeEnvironment,
  resolveAllowedStatefulCodeEnvironments,
} from '../stateful-code';
export type { StatefulCodeEnvironment } from '../stateful-code';

/**
 * Why a run ended when a question or approval was left unanswered past its deadline. It is the
 * text of the live error and of the error saved on the paused reply, so both read the same.
 */
export const APPROVAL_EXPIRED_ERROR = 'Approval expired before a decision was made';

export namespace Agents {
  export interface TerminalOutcome {
    createdAt: number;
    status: 'complete' | 'aborted' | 'error';
    approvalExpired?: true;
    userMessageId: string;
    responseMessageId: string;
    clientRequestId?: string;
    /** When the generation ended, on the same clock as `createdAt`. */
    completedAt?: number;
  }

  export type MessageType = 'human' | 'ai' | 'generic' | 'system' | 'function' | 'tool' | 'remove';

  export type ImageDetail = 'auto' | 'low' | 'high';

  export type ReasoningContentText = {
    type: ContentTypes.THINK;
    think: string;
  };

  export type MessageContentText = {
    type: ContentTypes.TEXT;
    text: string;
    tool_call_ids?: string[];
  };

  export type AgentUpdate = {
    type: ContentTypes.AGENT_UPDATE;
    agent_update: {
      index: number;
      runId: string;
      agentId: string;
    };
  };

  export type MessageContentImageUrl = {
    type: ContentTypes.IMAGE_URL;
    image_url: string | { url: string; detail?: ImageDetail };
  };

  export type MessageContentVideoUrl = {
    type: ContentTypes.VIDEO_URL;
    video_url: { url: string };
  };

  export type MessageContentInputAudio = {
    type: ContentTypes.INPUT_AUDIO;
    input_audio: {
      data: string;
      format: string;
    };
  };

  export type MessageContentComplex =
    | ReasoningContentText
    | AgentUpdate
    | MessageContentText
    | MessageContentImageUrl
    | MessageContentVideoUrl
    | MessageContentInputAudio
    | SummaryContentPart
    | ToolCallContent
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | (Record<string, any> & { type?: ContentTypes | string })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | (Record<string, any> & { type?: never });

  export type MessageContent = string | MessageContentComplex[];

  /**
   * A call to a tool.
   */
  /** A tool call inside a subagent transcript, with the scope its saved files may carry. */
  export type SubagentAttachmentCall = { id: string; agentId?: string; stepId?: string };

  export type ToolCall = {
    /** Optional discriminator on saved tool calls. */
    type?: ToolCallTypes.TOOL_CALL | 'tool_call';
    /** The name of the tool to be called */
    name: string;
    /** The saved pause stopped this call before execution, at its permission gate. */
    awaitingApproval?: true;
    /** Host-derived MCP server identity retained to disambiguate historical tool keys. */
    mcpServerName?: string;

    /** The arguments to the tool call */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args?: string | Record<string, any>;

    /** If provided, an identifier associated with the tool call */
    id?: string;
    /** Host run-step identity; unlike provider ids, this is unique across turns. */
    stepId?: string;
    /** If provided, the output of the tool call */
    output?: string;
    /** The tool that ran when `name` is the dispatcher tool. */
    dispatched?: DispatchedToolCall;
    /** Host-owned durable receipt for a detached ordinary tool result.
     * It lives beside the original call so reload, manual collection, and
     * automatic continuation all arbitrate the same result identity. */
    backgroundTask?: {
      version: 1;
      taskId: string;
      toolName: string;
      status: 'completed' | 'error';
      /** Additive rolling-deploy-compatible cancellation discriminator. */
      cancelled?: true;
      settledAt: Date;
      resultClaim?: {
        kind: 'manual' | 'wakeup';
        claimId: string;
        claimedAt: Date;
        /** Response generation that owns a manual delivery claim. */
        generationId?: string;
      };
    };
    /** The server sent a bounded preview of `output`; the full value loads on demand. */
    outputTruncated?: true;
    /** Length of the full `output` in UTF-16 code units, present with `outputTruncated`. */
    outputLength?: number;
    /** The server sent a bounded preview of `args`; the full value loads on demand. */
    argsTruncated?: true;
    /** Length of the full serialized `args`, present with `argsTruncated`. */
    argsLength?: number;
    /** Preserves the requested execution mode if a subagent's argument preview omits it. */
    subagentBackgroundRequested?: true;
    /** The server left out `subagent_content`; the full value loads on demand. */
    subagentContentOmitted?: true;
    /** Number of top-level parts in the omitted `subagent_content`. */
    subagentContentParts?: number;
    /** Tool calls inside the omitted `subagent_content` that the message's attachments were
     *  saved under, with their scope, so those files still route to this call before the
     *  transcript loads. */
    subagentAttachmentCalls?: SubagentAttachmentCall[];
    /** When the stored message last changed, set on previews so a client cache of the full part
     *  is keyed to the stored version it came from. */
    previewRevision?: string;
    /** The tool call was rejected before execution because its input failed schema validation. */
    inputValidationError?: true;
    /** Server-stamped provenance; see `PartMetadata.executor`. */
    executor?: 'attached_workspace';
    /**
     * Server-stamped id of the skill a `skill` call loaded. Names are unique only per author,
     * so this is what names the skill that ran; a call saved without it can vouch only for its
     * output. Public share links leave it out.
     */
    skillId?: string;
    /** Server stamp on a skill edit made under learning; see `TSkillLearningStamp`. Public share
     *  links leave it out. */
    skillLearning?: TSkillLearningStamp;
    /** Auth URL */
    auth?: string;
    /** Expiration time */
    expires_at?: number;
    /**
     * When set, this tool call is paused for human review.
     * The presence of this field signals the UI to render approval controls
     * instead of the in-flight tool execution state.
     */
    approval?: {
      actionId: string;
      allowed_decisions: ToolApprovalDecisionType[];
      description?: string;
      remember_scope?: 'chat' | 'always';
      remember_unavailable?: 'connection' | 'disabled' | 'storage' | 'background';
      /** Server-authored: an `approve` may carry `scope: 'session'` for this call. */
      allow_always?: boolean;
      /** Server-authored: a plugin brings the tool, see `ToolReviewConfig.plugin_tool`. */
      plugin_tool?: ToolReviewConfig['plugin_tool'];
      /** The reviewer's decision once submitted; absent while the call still awaits review. */
      decision?: ToolApprovalDecisionType;
      /** The reason the reviewer gave with the decision. */
      reason?: string;
    };
    /**
     * What this call asked the person before it could finish, oldest first. The last entry waits
     * for an answer while it has none and the call has no output.
     */
    inputs?: ToolInputRecord[];
  };

  /** One question of a tool call, with the answer once it was given. */
  export type ToolInputRecord = {
    actionId: string;
    form: ToolInputForm;
    answer?: ToolInputAnswer;
  };

  export type ToolEndEvent = {
    /** The Step Id of the Tool Call */
    id: string;
    completed_at?: number;
    /** The Completed Tool Call */
    tool_call?: ToolCall;
    /** The content index of the tool call */
    index: number;
  };

  export type ToolCallContent = {
    type: ContentTypes.TOOL_CALL;
    tool_call?: ToolCall;
  };

  /**
   * A chunk of a tool call (e.g., as part of a stream).
   * When merging ToolCallChunks (e.g., via AIMessageChunk.__add__),
   * all string attributes are concatenated. Chunks are only merged if their
   * values of `index` are equal and not None.
   *
   * @example
   * ```ts
   * const leftChunks = [
   *   {
   *     name: "foo",
   *     args: '{"a":',
   *     index: 0
   *   }
   * ];
   *
   * const leftAIMessageChunk = new AIMessageChunk({
   *   content: "",
   *   tool_call_chunks: leftChunks
   * });
   *
   * const rightChunks = [
   *   {
   *     name: undefined,
   *     args: '1}',
   *     index: 0
   *   }
   * ];
   *
   * const rightAIMessageChunk = new AIMessageChunk({
   *   content: "",
   *   tool_call_chunks: rightChunks
   * });
   *
   * const result = leftAIMessageChunk.concat(rightAIMessageChunk);
   * // result.tool_call_chunks is equal to:
   * // [
   * //   {
   * //     name: "foo",
   * //     args: '{"a":1}'
   * //     index: 0
   * //   }
   * // ]
   * ```
   *
   * @property {string} [name] - If provided, a substring of the name of the tool to be called
   * @property {string} [args] - If provided, a JSON substring of the arguments to the tool call
   * @property {string} [id] - If provided, a substring of an identifier for the tool call
   * @property {number} [index] - If provided, the index of the tool call in a sequence
   */
  export type ToolCallChunk = {
    name?: string;

    args?: string;

    id?: string;

    index?: number;

    type?: 'tool_call_chunk';
  };

  /** Event names are of the format: on_[runnable_type]_(start|stream|end).

  Runnable types are one of:

  llm - used by non chat models
  chat_model - used by chat models
  prompt -- e.g., ChatPromptTemplate
  tool -- LangChain tools
  chain - most Runnables are of this type
  Further, the events are categorized as one of:

  start - when the runnable starts
  stream - when the runnable is streaming
  end - when the runnable ends
  start, stream and end are associated with slightly different data payload.

  Please see the documentation for EventData for more details. */
  export type EventName = string;
  export type RunStep = {
    type: StepTypes;
    id: string; // #new
    runId?: string; // #new
    agentId?: string; // #new
    index: number; // #new
    stepIndex?: number; // #new
    /** Group ID for parallel content - parts with same groupId are displayed in columns */
    groupId?: number; // #new
    stepDetails: StepDetails;
    summary?: SummaryContentPart;
    /** Optional to mirror the agents SDK, which omits usage until a step reports it. */
    usage?: null | object;
    /** Epoch ms the step was opened. Emitted by `@librechat/agents` >= 3.4.6. */
    created_at?: number;
    status?: RunStepStatus;
  };

  /** Lifecycle status of a run step. `in_progress` until a terminal close. */
  export type RunStepStatus = 'in_progress' | 'completed' | 'cancelled' | 'failed';

  /** Terminal status a run step can close with. */
  export type RunStepClosedStatus = Exclude<RunStepStatus, 'in_progress'>;

  /**
   * Payload of {@link StepEvents.ON_RUN_STEP_CLOSED}. Emitted once per step
   * when it reaches a terminal state, including steps swept at end-of-run
   * because the caller aborted — which is the only signal that distinguishes
   * a stopped step from one still in flight.
   */
  export type ToolPreparationMarker = {
    id: string;
    index?: number;
    toolCallId?: string;
    observed_at: number;
  };

  export type ToolCallsDispatchedEvent = {
    dispatched_at: number;
    runId?: string;
    toolCalls: Array<{ id: string; name: string; stepId?: string }>;
  };

  export type RunStepClosedEvent = {
    id: string;
    index: number;
    type: StepTypes;
    status: RunStepClosedStatus;
    /** Epoch ms the step was opened, when the emitter knows it. */
    created_at?: number;
    /** Epoch ms the step reached its terminal state. */
    closed_at: number;
    runId?: string;
    agentId?: string;
    groupId?: number;
    stepIndex?: number;
    /** Added by the host: why the step's tool call gave no result. */
    cause?: ToolCause;
  };

  /** Content part for aggregated message content */
  export interface ContentPart {
    type: string;
    text?: string;
    [key: string]: unknown;
  }

  /** User message metadata for rebuilding submission on reconnect */
  export interface UserMessageMeta {
    /** The image area of the turn, so a paused run applies it again. */
    imageEdit?: TImageEdit;
    /** Canonical, nonsecret revision used to verify owner-only private text. */
    privacyRevision?: string;
    messageId: string;
    parentMessageId?: string;
    conversationId?: string;
    text?: string;
    /** Skill selections on the turn, carried so a HITL-resumed turn's reconstructed
     *  requestMessage keeps its skill pills (they aren't on the DB row the client refetches
     *  until reload). */
    manualSkills?: string[];
    alwaysAppliedSkills?: string[];
    /** What started the turn, when no person sent it. */
    trigger?: TMessageTrigger;
  }

  /** Client-safe state for one sign-in prompt, of an MCP server or an action, that remains actionable. */
  export interface PendingMCPOAuthPrompt {
    stepId: string;
    runId?: string;
    index: number;
    toolCallId?: string;
    toolName: string;
    authURL: string;
    expiresAt?: number;
  }

  /** State data sent to reconnecting clients */
  export interface ResumeState {
    runSteps: RunStep[];
    /** Aggregated content parts - can be MessageContentComplex[] or ContentPart[] */
    aggregatedContent?: MessageContentComplex[];
    userMessage?: UserMessageMeta;
    responseMessageId?: string;
    /** True when the live generation replaces an existing assistant branch. */
    isRegenerate?: boolean;
    conversationId?: string;
    sender?: string;
    iconURL?: string;
    model?: string;
    titleEvent?: {
      event: 'title';
      data?: {
        conversationId?: string;
        title?: string;
      };
    };
    replayEvents?: Array<{
      event: string;
      data?: unknown;
      [key: string]: unknown;
    }>;
    /** Pending sign-in prompts of MCP servers and actions, projected from durable stream state. */
    pendingOAuthPrompts?: PendingMCPOAuthPrompt[];
    /** Cumulative provider-reported usage for the run; backfills usage totals on resume */
    collectedUsage?: TTokenUsageEvent[];
    /** Latest context window snapshot; restores the usage gauge on resume */
    contextUsage?: TContextUsageEvent;
    /**
     * Live pending approval when the run is paused for human review. Carried in
     * the resume contract (not just /chat/status) so a reloading or
     * cross-replica client can rebuild and render the prompt from `resumeState`.
     */
    pendingAction?: PendingAction;
    /**
     * Steers queued server-side but not yet injected into the run. Injected
     * steers already live inside `aggregatedContent`; these are the remainder,
     * so a reconnecting client can rebuild its pending-steer chips.
     */
    pendingSteers?: TPendingSteer[];
    /** This generation accepted manual compaction; its run steps show if it has started. */
    pendingCompaction?: true;
  }
  /**
   * Represents a run step delta i.e. any changed fields on a run step during
   * streaming.
   */
  export interface RunStepDeltaEvent {
    /**
     * The identifier of the run step, which can be referenced in API endpoints.
     */
    id: string;
    /**
     * The delta containing the fields that have changed on the run step.
     */
    delta: ToolCallDelta;
    /** SDK receipt timestamp before awaited step dispatch, when available. */
    observed_at?: number;
  }
  export type StepDetails = MessageCreationDetails | ToolCallsDetails;
  export type MessageCreationDetails = {
    type: StepTypes.MESSAGE_CREATION;
    message_creation: {
      message_id: string;
      /** Provider content kind and Open Responses semantic text channel. */
      content_type?: 'text' | 'think';
      phase?: 'commentary' | 'final_answer';
    };
  };
  export type ToolCallsDetails = {
    type: StepTypes.TOOL_CALLS;
    tool_calls?: AgentToolCall[];
  };
  export type ToolCallDelta = {
    type: StepTypes.TOOL_CALLS | string;
    tool_calls?: ToolCallChunk[];
    auth?: string;
    expires_at?: number;
    /** Approval metadata, set when a tool call is paused for human review. */
    approval?: {
      actionId: string;
      allowed_decisions: ToolApprovalDecisionType[];
      description?: string;
    };
  };
  /**
   * Mirrors the agents SDK's function tool-call variant: `arguments` may arrive as a
   * parsed object, and `output` is attached by LibreChat aggregation only once available
   * (older stored function calls contain both as strings).
   */
  export type AgentFunctionToolCall = {
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string | object;
      output?: string | null;
    };
  };

  export type AgentToolCall = AgentFunctionToolCall | ToolCall;

  /**
   * Human-in-the-loop interrupt categories. The discriminator on
   * {@link HumanInterruptPayload}.
   *
   * - `tool_approval`: agent paused before executing one or more tools; user
   *   approves / rejects / edits each call.
   * - `ask_user_question`: agent invoked the `AskUserQuestion` tool to gather
   *   clarification; user replies with free-form text (or selects an option).
   *
   * - `tool_input`: tools that already started need an answer from the user before
   *   they can finish. The calls of one pause are answered together.
   *
   * `tool_approval` is a permission gate; the other two are clarification
   * channels — they share the {@link PendingAction} envelope but have different
   * UI affordances and resume payloads.
   */
  export type HumanInterruptType = 'tool_approval' | 'ask_user_question' | 'tool_input';

  /** String enum of decision kinds the user can make on a paused tool call. */
  export type ToolApprovalDecisionType = 'approve' | 'reject' | 'edit' | 'respond';

  /**
   * One pending tool execution awaiting user review.
   * Field naming mirrors LangChain HumanInterrupt's `ActionRequest`.
   */
  export interface ToolApprovalRequest {
    /** Tool name as registered with the agent */
    name: string;
    /** Sanitized arguments (no auth tokens / file blobs). May be string or parsed object. */
    arguments: string | Record<string, unknown>;
    /** Provider tool_call_id linking this request to the model's tool_use block */
    tool_call_id: string;
    /** Optional human-readable description shown alongside the prompt */
    description?: string;
    /** Server-authored provenance. Absent for user, MCP, action, and older tool calls. */
    source?: 'librechat_code';
  }

  /**
   * Per-call review configuration: which decisions the user is allowed to make.
   *
   * `tool_call_id` (NOT `action_name`) is the join key against
   * {@link ToolApprovalRequest.tool_call_id}. By-position mapping breaks the
   * moment a single batch contains the same tool called twice — e.g. a model
   * fanning out two `mcp:server:search` calls in parallel — so always join
   * by `tool_call_id`. `action_name` is retained for display only.
   */
  export interface ToolReviewConfig {
    remember_scope?: 'chat' | 'always';
    remember_unavailable?: 'connection' | 'disabled' | 'storage' | 'background';
    action_name: string;
    tool_call_id: string;
    allowed_decisions: ToolApprovalDecisionType[];
    /**
     * Server-authored: the user may approve this call for the rest of the conversation
     * (`scope: 'session'`). Absent when `toolApproval.allowAlways` is off or the tool is
     * ineligible (admin `deny`/`ask` match, native code tool, wildcard name).
     */
    allow_always?: boolean;
    /**
     * Server-authored: a skill of this plugin brings the tool. An approval then covers its later
     * calls in this answer, and with `always` it may be remembered (`scope: 'always'`). Calls of
     * one pause that share a `group` are one question.
     */
    plugin_tool?: { plugin: string; group: string; always: boolean };
  }

  /** Interrupt payload for a tool-approval pause. */
  export interface ToolApprovalInterruptPayload {
    type: 'tool_approval';
    /** The subagent whose tools ask. */
    subagent?: { agent_id?: string; run_id?: string };
    action_requests: ToolApprovalRequest[];
    review_configs: ToolReviewConfig[];
  }

  /** A selectable answer for an ask-user-question prompt. */
  export interface AskUserQuestionOption {
    label: string;
    value: string;
  }

  /** The question itself: free-form prompt with optional curated answers. */
  export interface AskUserQuestionRequest {
    question: string;
    /** Optional descriptive context for the prompt; mirrors the SDK field. */
    description?: string;
    options?: AskUserQuestionOption[];
    /** When true the user may pick several options; the answer is their
     *  selected option values joined with ", ". */
    multiSelect?: boolean;
  }

  /** One independently answerable question in a batched clarification. */
  export interface AskUserQuestionBatchItem extends AskUserQuestionRequest {
    /** Batch-unique identifier used to map the submitted answer. */
    id: string;
    /** Optional short heading rendered above the question. */
    header?: string;
  }

  /** Input shape for one tool call that asks several related questions. */
  export interface AskUserQuestionsRequest {
    questions: AskUserQuestionBatchItem[];
  }

  /** Interrupt payload for an ask-user-question pause. */
  export interface AskUserQuestionInterruptPayload {
    type: 'ask_user_question';
    question: AskUserQuestionRequest;
    /** Present for a batched clarification; `question` remains the first-item fallback. */
    questions?: AskUserQuestionBatchItem[];
    /**
     * The ask tool call that raised this interrupt (mirrors the SDK field,
     * present from `@librechat/agents` > 3.3.8). Lets the question/answer
     * stamps target the exact tool-call part instead of guessing by
     * position when a model emits several ask calls in one turn.
     */
    tool_call_id?: string;
  }

  /** One tool call that waits for an answer. Mirrors the SDK's `ToolInputRequest`. */
  export interface ToolInputRequest {
    tool_call_id: string;
    name: string;
    arguments: Record<string, unknown>;
    request: ToolInputForm;
    /** 1 for the first question of this call. */
    round: number;
  }

  /** The subagent whose tools ask. */
  export interface ToolInputSubagent {
    agent_id?: string;
    /** The call that started it, which may itself be that of a subagent. */
    parent_tool_call_id?: string;
    /** The calls that led to it, from the one in the reply to `parent_tool_call_id`. */
    path?: string[];
  }

  /** Interrupt payload for tool calls that wait for an answer. */
  export interface ToolInputInterruptPayload {
    type: 'tool_input';
    /** Identifies this pause to the SDK, which takes no answer to another one. */
    id: string;
    requests: ToolInputRequest[];
    /** Set when the calls are those of a subagent. */
    subagent?: ToolInputSubagent;
  }

  /**
   * Discriminated by `type`. Mirrors `@librechat/agents`'s `HumanInterruptPayload`
   * so the SDK's `Run.getInterrupt()` output can be embedded directly.
   */
  export type HumanInterruptPayload =
    | ToolApprovalInterruptPayload
    | AskUserQuestionInterruptPayload
    | ToolInputInterruptPayload;

  /**
   * Server-side record of a job that is waiting for user input.
   * Persisted with the job; consumed by approval routes and the status endpoint.
   */
  export interface PendingAction {
    /** Stable identifier used in approval URLs */
    actionId: string;
    streamId: string;
    /** Agent that owns this pause, safe to echo in a resume request. */
    resumeAgentId?: string;
    conversationId?: string;
    /** Stable per-turn identifier (LangGraph checkpoint_ns) when available */
    runId?: string;
    responseMessageId?: string;
    payload: HumanInterruptPayload;
    createdAt: number;
    /** Optional expiry; clients should treat past `expiresAt` as stale */
    expiresAt?: number;
    /**
     * SDK interrupt id (`RunInterruptResult.interruptId`). Persisted so a
     * cross-process resume can correlate the decision with the LangGraph
     * interrupt after the original `Run` object is gone.
     */
    interruptId?: string;
    /**
     * LangGraph `thread_id` the run was bound to (`RunInterruptResult.threadId`).
     * Required, with the checkpointer, to rebuild `Command({ resume })` on a
     * worker that didn't originate the run.
     */
    threadId?: string;
    /**
     * Stable server-only project context identity captured when this action paused.
     * This is intentionally omitted from all client-facing projections.
     */
    projectContextKey?: string;
    /**
     * Fingerprint of the request fields that determine the agent/graph + tool set
     * (endpoint, agent_id, model, spec, ephemeralAgent), captured at pause time. The
     * resume route recomputes it from the resume request and rejects a mismatch — the
     * guard that catches an ephemeral-agent config swap, where `agent_id` is undefined
     * so the id check can't.
     */
    requestFingerprint?: string;
    /** Current-version fingerprint; server-only and omitted from client projections. */
    requestFingerprintV2?: string;
    /**
     * Graph-determining request fields (endpoint, agent_id, model, spec, promptPrefix,
     * ephemeralAgent) captured at pause. The resume route REPLAYS these onto the request
     * before rebuilding the run, so a reload/cross-replica resume — where the client can
     * no longer reconstruct the ephemeral config — still rebuilds the same agent/graph.
     */
    resumeContext?: Record<string, unknown>;
    /**
     * Credits the paused turn held against its owner's balance. The run that continues after the
     * decision holds as much again. Server-only; absent when balances were off.
     */
    heldCredits?: number;
    /** Server-only identities of the initialized participants bound to this pause. */
    resumeAgentIds?: string[];
    /**
     * Opaque, server-only identity of the stateful code targets selected when a
     * tool approval paused. Resume rejects a changed target before provider or
     * tool execution so an approval cannot migrate to another VM or workspace.
     */
    codeExecutionBinding?: CodeExecutionApprovalBinding;
    toolApprovalBindings?: Record<string, ToolApprovalGrantBinding>;
    /** Server-only: what an answer about a tool of a plugin's skill is about, by call. */
    pluginToolBindings?: PluginToolBinding[];
    /** Server-only: what the person allowed for the rest of this answer, as `agentId` and `group`. */
    pluginToolAnswers?: PluginToolAnswer[];
    /**
     * Server-only MCP key-spelling pairs the paused run knew for the tools it offered
     * "Always allow", including pairs lazily resolved subagents reported. Resume rechecks
     * eligibility against them before remembering a tool.
     */
    toolApprovalAliases?: Array<{ name: string; aliasName: string; present?: string }>;
    /** Server-only remote A2A tasks waiting for an answer, canceled on stop or expiry. */
    a2aPausedTasks?: Array<{ runtimeId: string; taskId: string }>;
  }

  /** What an approval covers until the answer ends. It reaches no other agent and no subagent. */
  export interface PluginToolAnswer {
    agentId: string;
    group: string;
    /** The subagent's own run, where one calls the tool. */
    run?: string;
    /** Stands for what the person was asked about: the skills, the connection and the sign-in. */
    identity: string;
  }

  /** A call the person was asked about, or will be once the pause is over. */
  export interface PluginToolBinding extends PluginToolAnswer {
    callId: string;
    /** Tells two calls of one agent apart that have the same id. */
    stepId?: string;
    toolName: string;
    plugin: string;
    /** `unclear` where the card could belong to more than one call. None while it has no card. */
    card?: 'own' | 'unclear';
    /** What "Always allow" stores: one for each skill that brings the tool. */
    grants: ToolApprovalGrantBinding[];
    /** Whether the pause offered to store them. */
    always: boolean;
    /** Whether a yes covers later calls too, and not only this one. */
    lasts: boolean;
  }

  export interface CodeExecutionApprovalTargetBinding {
    /** Agent identity when available; anonymous ephemeral agents use null. */
    agentId: string | null;
    /** SHA-256 of the resolved route, worker and runtime-session identity. */
    targetHash: string;
  }

  export interface CodeExecutionApprovalBinding {
    version: 1;
    targets: CodeExecutionApprovalTargetBinding[];
  }

  /**
   * Scope of a tool-approval decision. `once` (the default) applies to this call only.
   * `session` on an `approve` auto-approves the same tool for the rest of the
   * conversation, and is accepted only when the call's review config sets
   * `allow_always`. `always` on an `approve` is remembered for this person in all chats, and
   * accepted only for a tool of a plugin's skill whose review config offers it.
   */
  export type DecisionScope = 'once' | 'session' | 'always';

  /**
   * Per-tool decision returned from the approval UI.
   * Wire format. The host adapts each entry to the SDK's discriminated
   * `ToolApprovalDecision` (e.g. `{ type: 'edit', updatedInput }`) at the resume route.
   *
   * Constraints:
   * - `editedArguments` is required when `decision === 'edit'`.
   * - `responseText` is required when `decision === 'respond'`.
   * - `reason` is optional metadata; useful for reject/edit audit trails.
   * - `scope` defaults to `'once'`.
   */
  export interface ToolApprovalResolution {
    tool_call_id: string;
    decision: ToolApprovalDecisionType;
    editedArguments?: Record<string, unknown>;
    responseText?: string;
    reason?: string;
    scope?: DecisionScope;
  }

  /** Wire format for an ask-user-question response. */
  export interface AskUserQuestionResolution {
    answer: string;
  }

  /** Wire format for a batched ask-user-question response. */
  export interface AskUserQuestionsResolution {
    answers: Record<string, string>;
  }

  /** Wire format for a `tool_input` response: one answer for each waiting call, by its id. */
  export interface ToolInputResolution {
    inputs: Record<string, ToolInputAnswer>;
  }

  export interface ExtendedMessageContent {
    type?: string;
    text?: string;
    input?: string;
    index?: number;
    id?: string;
    name?: string;
  }
  /**
   * Represents a message delta i.e. any changed fields on a message during
   * streaming.
   */
  export interface MessageDeltaEvent {
    /**
     * The identifier of the message, which can be referenced in API endpoints.
     */
    id: string;
    /**
     * The delta containing the fields that have changed on the Message.
     */
    delta: MessageDelta;
  }
  /**
   * The delta containing the fields that have changed on the Message.
   */
  export interface MessageDelta {
    /**
     * The content of the message in array of text and/or images.
     */
    content?: Agents.MessageContentComplex[];
  }

  /**
   * Represents a reasoning delta i.e. any changed fields on a message during
   * streaming.
   */
  export interface ReasoningDeltaEvent {
    /**
     * The identifier of the message, which can be referenced in API endpoints.
     */
    id: string;

    /**
     * The delta containing the fields that have changed.
     */
    delta: ReasoningDelta;
  }

  /**
   * The reasoning delta containing the fields that have changed on the Message.
   */
  export interface ReasoningDelta {
    /**
     * The content of the message in array of text and/or images.
     */
    content?: MessageContentComplex[];
  }

  export type ReasoningDeltaUpdate = { type: ContentTypes.THINK; think: string };
  export type ContentType =
    | ContentTypes.THINK
    | ContentTypes.TEXT
    | ContentTypes.IMAGE_URL
    | ContentTypes.VIDEO_URL
    | ContentTypes.INPUT_AUDIO
    | string;

  export interface SummarizeStartEvent {
    agentId: string;
    provider: string;
    model?: string;
    messagesToRefineCount: number;
    summaryVersion: number;
  }

  export interface SummarizeDeltaEvent {
    id: string;
    /**
     * Discard what the step has streamed so far, then apply `delta`. Deltas arrive while the
     * provider is still responding, so an attempt that is then abandoned (a retry, a fallback
     * provider) has already shown text; the next attempt's first delta carries this, or a delta
     * with no content when no attempt follows.
     */
    reset?: boolean;
    delta: {
      summary: SummaryContentPart;
    };
  }

  export interface SummarizeCompleteEvent {
    id: string;
    agentId: string;
    summary?: SummaryContentPart;
    error?: string;
  }
}

export type ToolCallResult = {
  user: string;
  toolId: string;
  result?: unknown;
  messageId: string;
  partIndex?: number;
  blockIndex?: number;
  conversationId: string;
  attachments?: TAttachment[];
};

export enum AuthTypeEnum {
  ServiceHttp = 'service_http',
  OAuth = 'oauth',
  None = 'none',
}

export enum AuthorizationTypeEnum {
  Bearer = 'bearer',
  Basic = 'basic',
  Custom = 'custom',
}

export enum TokenExchangeMethodEnum {
  DefaultPost = 'default_post',
  BasicAuthHeader = 'basic_auth_header',
}

export type Action = {
  action_id: string;
  type?: string;
  settings?: Record<string, unknown>;
  metadata: ActionMetadata;
  version: number | string;
  agent_id: string;
};

export type ActionMetadata = {
  api_key?: string;
  auth?: ActionAuth;
  domain?: string;
  privacy_policy_url?: string;
  raw_spec?: string;
  oauth_client_id?: string;
  oauth_client_secret?: string;
};

export type ActionAuth = {
  authorization_type?: AuthorizationTypeEnum;
  custom_auth_header?: string;
  type?: AuthTypeEnum;
  authorization_content_type?: string;
  authorization_url?: string;
  client_url?: string;
  scope?: string;
  token_exchange_method?: TokenExchangeMethodEnum;
};

export type ActionMetadataRuntime = ActionMetadata & {
  oauth_access_token?: string;
  oauth_refresh_token?: string;
  oauth_token_expires_at?: Date;
};

export type MCP = {
  serverName: string;
  metadata: MCPMetadata;
  agent_id?: string;
};

export type MCPMetadata = Omit<ActionMetadata, 'auth'> & {
  name?: string;
  description?: string;
  url?: string;
  tools?: string[];
  auth?: MCPAuth;
  icon?: string;
  trust?: boolean;
};

export type MCPAuth = ActionAuth;

export type AgentToolType = {
  tool_id: string;
  metadata: ToolMetadata;
  agent_id?: string;
};

export type ToolMetadata = TPlugin;

export interface BaseMessage {
  content: string;
  role?: string;
  [key: string]: unknown;
}

export interface BaseGraphState {
  [key: string]: unknown;
}

export type GraphEdge = {
  /** Agent ID, use a list for multiple sources */
  from: string | string[];
  /** Agent ID, use a list for multiple destinations */
  to: string | string[];
  description?: string;
  /** Can return boolean or specific destination(s) */
  condition?: (state: BaseGraphState) => boolean | string | string[];
  /** 'handoff' creates tools for dynamic routing, 'direct' creates direct edges, which also allow parallel execution */
  edgeType?: 'handoff' | 'direct';
  /**
   * For direct edges: Optional prompt to add when transitioning through this edge.
   * String prompts can include variables like {results} which will be replaced with
   * messages from startIndex onwards. When {results} is used, excludeResults defaults to true.
   *
   * For handoff edges: Description for the input parameter that the handoff tool accepts,
   * allowing the supervisor to pass specific instructions/context to the transferred agent.
   *
   * The callback receives a minimal structural view of the run's messages (data-provider
   * cannot depend on langchain's BaseMessage): every langchain message satisfies
   * `{ content: unknown }`, and callbacks typed against richer structural message shapes
   * remain assignable. The promise branch mirrors the agents SDK signature exactly —
   * widening it (e.g. to `Promise<string | undefined>`) would break assignability of
   * stored edges into the SDK's `GraphEdge`.
   */
  prompt?:
    | string
    | ((
        messages: { content: unknown }[],
        runStartIndex: number,
      ) => string | Promise<string> | undefined);
  /**
   * When true, excludes messages from startIndex when adding prompt.
   * Automatically set to true when {results} variable is used in prompt.
   */
  excludeResults?: boolean;
  /**
   * For handoff edges: Customizes the parameter name for the handoff input.
   * Defaults to "instructions" if not specified.
   * Only applies when prompt is provided for handoff edges.
   */
  promptKey?: string;
};

/* Agent types */

export type AgentAvatar = {
  filepath: string;
  source: string;
};

export type AgentParameterValue = number | string | null;

export type AgentModelParameters = {
  model?: string;
  temperature: AgentParameterValue;
  maxContextTokens: AgentParameterValue;
  max_context_tokens: AgentParameterValue;
  max_output_tokens: AgentParameterValue;
  top_p: AgentParameterValue;
  frequency_penalty: AgentParameterValue;
  presence_penalty: AgentParameterValue;
  useResponsesApi?: boolean;
  web_search?: boolean;
};

export interface AgentBaseResource {
  /**
   * A list of file IDs made available to the tool.
   */
  file_ids?: Array<string>;
  /**
   * A list of files already fetched.
   */
  files?: Array<TFile>;
}

export interface AgentToolResources {
  [EToolResources.image_edit]?: AgentBaseResource;
  [EToolResources.execute_code]?: ExecuteCodeResource;
  [EToolResources.file_search]?: AgentFileResource;
  [EToolResources.context]?: AgentBaseResource;
  /** @deprecated Use context instead */
  [EToolResources.ocr]?: AgentBaseResource;
}
/**
 * A resource for the execute_code tool.
 * Contains file IDs made available to the tool (max 20 files) and already fetched files.
 */
export type ExecuteCodeResource = AgentBaseResource;

export interface AgentFileResource extends AgentBaseResource {
  /**
   * The ID of the vector store attached to this agent. There
   * can be a maximum of 1 vector store attached to the agent.
   */
  vector_store_ids?: Array<string>;
}
export type SupportContact = {
  name?: string;
  email?: string;
};

export type AgentOwnerContact = {
  name?: string;
};

/**
 * Configuration for spawning subagents (isolated-context child agents) from an agent.
 * When `enabled` is true, the agent gets a subagent-spawn tool that can delegate work
 * to itself, listed single-agent targets, and/or explicit saved-agent teams.
 */
export type AgentSubagentGraphEdge = Omit<
  GraphEdge,
  'edgeType' | 'condition' | 'prompt' | 'promptKey'
> & {
  edgeType: 'direct';
  condition?: never;
  prompt?: string;
  promptKey?: never;
};

/** A bounded saved-agent team that can be spawned as one isolated child graph. */
export type AgentSubagentGraph = {
  /** Stable spawn-tool enum value for the team. */
  type: string;
  name: string;
  description: string;
  /** Member IDs. In create/update payloads, an empty ID refers to the current agent. */
  agent_ids: string[];
  edges: AgentSubagentGraphEdge[];
  /** Entry member ID. In create/update payloads, an empty ID refers to the current agent. */
  entry_agent_id: string;
  /** Result member ID. In create/update payloads, an empty ID refers to the current agent. */
  result_agent_id: string;
};

export type AgentSubagentsConfig = {
  enabled?: boolean;
  /** Enables saved graph teams independently. Omitted legacy records follow enabled. */
  graphsEnabled?: boolean;
  /** When true (default), the agent may spawn itself in an isolated context. */
  allowSelf?: boolean;
  /** Share current-turn files with authorized descendants. Off unless explicitly enabled. */
  shareFiles?: boolean;
  /** Specific agents that may be spawned as subagents. */
  agent_ids?: string[];
  /** Explicit saved-agent teams that may be spawned as bounded child graphs. */
  graphs?: AgentSubagentGraph[];
};

export type AgentGitIdentity = {
  /** Commit author and committer display name. */
  name: string;
  /** Commit author and committer email address. */
  email: string;
};

// GitHub App bot noreply addresses contain `[bot]`, which Zod's email validator rejects.
const githubAppBotEmail =
  /^\d+\+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\[bot\]@users\.noreply\.github\.com$/i;
const standardGitEmail = z.string().email();

export const agentGitIdentitySchema: z.ZodType<AgentGitIdentity | undefined> = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !/[\0\r\n]/.test(value)),
    email: z
      .string()
      .trim()
      .max(254)
      .refine(
        (value) =>
          // Zod still runs refinements after .max() fails.
          value.length <= 254 &&
          !/[\0\r\n]/.test(value) &&
          (standardGitEmail.safeParse(value).success || githubAppBotEmail.test(value)),
      ),
  })
  .optional();

export type AgentInstructionsPromptSelection = NativePromptSelection;

/** A link from an agent to a native LibreChat prompt group used as its instructions. */
export type NativeAgentInstructionsPrompt = {
  source: 'native';
  groupId: string;
  selection: AgentInstructionsPromptSelection;
};

export type LangfuseAgentInstructionsPromptSelection = LangfusePromptSelection;

export type LangfuseAgentInstructionsPrompt = {
  source: 'langfuse';
  groupId: string;
  selection: LangfuseAgentInstructionsPromptSelection;
};

export type AgentInstructionsPrompt =
  | NativeAgentInstructionsPrompt
  | LangfuseAgentInstructionsPrompt;

/** Returned to an editor who lacks VIEW on the linked group; hides its identity. */
export type RestrictedAgentInstructionsPrompt = {
  source: TPromptGroupSource;
  restricted: true;
  matchesCurrent?: boolean;
};

/** Stable, machine-readable error codes for agent-instructions-prompt link failures. */
export const InstructionsPromptErrorCode = {
  /** The selection does not resolve (missing group, missing Production, revision not in
   *  group) or its content is blocked. */
  UNAVAILABLE: 'instructions_prompt_unavailable',
  /** The editor sets or changes a link to a group without PROMPTGROUP `VIEW`. */
  FORBIDDEN: 'instructions_prompt_forbidden',
  /** The role, ACL, or prompt-store lookup backing the write check failed unexpectedly
   *  (not a content-policy rejection). No detail about the failure is disclosed. */
  VALIDATION_FAILED: 'instructions_prompt_validation_failed',
} as const;

export type InstructionsPromptErrorCode =
  (typeof InstructionsPromptErrorCode)[keyof typeof InstructionsPromptErrorCode];

export const sdkRuntimeBindingSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    protocolVersion: z.literal(1),
  })
  .strict();

/** A remote A2A agent as the agent builder lists it. */
export interface A2AAgentOption {
  /** Its key in `endpoints.agents.sdkRuntimes`. */
  id: string;
  label: string;
}

/** What the remote agent's card says of it, as plain text. */
export interface A2AAgentSummary {
  name: string;
  description: string;
  host: string;
}

export type SdkRuntimeBinding = z.infer<typeof sdkRuntimeBindingSchema>;

/** `a2a` is a remote A2A agent. `other` is every other runtime, also one that is configured no more. */
export type AgentRuntimeKind = 'a2a' | 'other';

/** A plugin of an agent, with the version whose contents the one who added it agreed to. */
export interface AgentPlugin {
  id: string;
  version: number;
}

export type Agent = {
  _id?: string;
  id: string;
  /** Whether the agent's image tool can edit a selected area of an image. */
  imageEdit?: boolean;
  name: string | null;
  author?: string | null;
  /** Marketplace copies only; `disabled` is a takedown, and chat refuses the agent. */
  marketplace?: { listingId?: unknown; disabled?: boolean };
  /** The original custom endpoint name, lowercased */
  endpoint?: string | null;
  authorName?: string | null;
  description: string | null;
  created_at: number;
  avatar: AgentAvatar | null;
  instructions?: string | null;
  additional_instructions?: string | null;
  /** Links these instructions to a native prompt group revision instead of inline text. */
  instructionsPrompt?: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null;
  tools?: string[];
  /** The MCP servers that the agent's tools come from. */
  mcpServerNames?: string[];
  tool_kwargs?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  provider: AgentProvider;
  /** Selects an operator-installed SDK runtime; never contains executable code or credentials. */
  sdk_runtime?: SdkRuntimeBinding | null;
  model: string | null;
  model_parameters: AgentModelParameters;
  conversation_starters?: string[];
  tool_resources?: AgentToolResources;
  /** @deprecated Use edges instead */
  agent_ids?: string[];
  edges?: GraphEdge[];
  end_after_tools?: boolean;
  hide_sequential_outputs?: boolean;
  /** Treats the agent's model as unable to read images, so the run gives it a short text note
   *  in place of each image. Off leaves the decision to librechat.yaml. */
  text_only?: boolean;
  /** Whether a caller's model parameters count for this agent. Read it with `callerMay`. */
  allow_parameter_overrides?: boolean | null;
  /** Whether a caller's or a project's instructions are added after this agent's own. Read it
   *  with `callerMay`. */
  allow_caller_instructions?: boolean | null;
  /** Whether the agent is told how to draw small visuals in its answers, while the `visuals`
   *  capability is on. Unset counts as yes. */
  visuals?: boolean | null;
  /** Per-agent opt-in for stateful code sessions (requires the app-level capability). */
  stateful_code_sessions?: boolean;
  /** Stateful workspace sharing scope. Defaults to one workspace per user. */
  stateful_code_environment?: StatefulCodeEnvironment;
  /** Operator-configured managed or attached stateful execution environment. */
  code_environment_id?: string | null;
  /** Additional attached machines new chats may choose; the saved ID remains the default.
   * This allowlist never grants the user access to a machine. */
  code_environment_ids?: string[];
  /** Default attached workspace for new chats; empty means no agent default. */
  code_workspace_id?: string;
  /** Additional roots on the default workspace’s machine, preselected for new chats. */
  code_additional_workspace_ids?: string[];
  repositoryInstructions?: 'prefer' | 'defer' | 'off';
  /** Non-secret Git authorship injected into this agent's sandboxed commands. */
  git_identity?: AgentGitIdentity | null;
  artifacts?: ArtifactModes | '';
  recursion_limit?: number;
  isPublic?: boolean;
  /**
   * Whether the requesting user holds EDIT on this agent, so a single VIEW-scoped fetch can
   * serve consumers that only need the editable subset instead of issuing a second full
   * paginated walk under an EDIT-scoped cache key.
   *
   * Set by the list endpoint only; single-agent responses omit it. Treat absence as unknown
   * and fail open (`isEditable !== false`), never as `false`, since a client on an older
   * server would otherwise see an empty list rather than too many rows.
   *
   * Reflects the caller's ACL grant. The `MANAGE_AGENTS` capability bypasses ACL on write,
   * so a capability holder can edit agents this flag reports as not editable.
   */
  isEditable?: boolean;
  version?: number;
  category?: string;
  support_contact?: SupportContact;
  owner_contact?: AgentOwnerContact;
  /** Per-tool configuration options (deferred loading, allowed callers, etc.) */
  tool_options?: AgentToolOptions;
  /** The tools and MCP servers that use one of its secrets. The server keeps this list. */
  secret_tools?: string[];
  /** Attached action registrations, each `${encodedDomain}${actionDelimiter}${action_id}` */
  actions?: string[];
  /** Optional allowlist of skill ObjectIds. Only applies when `skills_enabled`. */
  skills?: string[];
  /** Master toggle for skill use on this agent. `true` = active (full catalog unless
   *  `skills` narrows it). `false`/undefined = inactive (no skills available). */
  skills_enabled?: boolean;
  /** Enables runtime skill creation without exposing an existing skill catalog. */
  skill_authoring_enabled?: boolean;
  /** Explicit catalog exposure while skills are enabled. Missing preserves legacy semantics. */
  skills_scope?: SkillsScope;
  /** Its skills and servers belong to the agent, for everybody who may use both. */
  plugins?: AgentPlugin[];
  /** Subagent spawning configuration — isolated-context child agents. */
  subagents?: AgentSubagentsConfig;
  /** Memory partition: `agent` isolates memories per (user, agent); default shared pool */
  memory_scope?: MemoryScope;
  /** `read` or `none`; unset leaves it to the entry point. The memory tool adds writing. */
  memory_access?: MemoryAccess | null;
  /** In lists only: what the agent runs on, when that is not a model set up here. */
  runtime?: AgentRuntimeKind;
};

/** Who may use a secret of an agent. */
export interface AgentSecretUses {
  /** Commands on connected computers, which find it in the variable of its name. */
  coding: boolean;
  /** The fields of built-in tools and MCP servers that it fills. */
  fields?: AgentSecretFieldUse[];
}

export interface AgentSecretFieldUse {
  /** A built-in tool by its key, or an MCP server with its prefix. */
  tool: string;
  field: string;
  /** The server has another address or other headers now, so it does not get the value. */
  changed?: true;
}

/** Something that a tool asks for, and that a secret can fill. */
export interface AgentSecretField {
  name: string;
  title?: string;
  required: boolean;
  /** Whether the value is a secret. An address or an index name is not. */
  sensitive: boolean;
}

/** A tool or MCP server of the agent, and what a secret can do for it. */
export interface AgentSecretTool {
  tool: string;
  kind: 'mcp' | 'builtin';
  name?: string;
  icon?: string;
  /** Whether the agent still has the tool. One without it stays listed while a secret is on. */
  attached: boolean;
  fields: AgentSecretField[];
  /** Whether a field without a secret is filled by each person. Otherwise it stays empty. */
  combines: boolean;
  /** Why no secret can be switched on for it. */
  blocked?: 'signs_in' | 'no_key' | 'unavailable';
}

/** A secret of an agent, as its editors see it. It never holds the value or a part of it. */
export interface AgentSecret {
  name: string;
  /** The only hosts that receive the value from a command, in a request header. */
  hosts: string[];
  uses: AgentSecretUses;
  /** For people who enter a value of their own, who can all read it. */
  note?: string;
  /** Whether a value is there. */
  saved: boolean;
  /** Why a value that was saved is gone. */
  lost?: 'account_deleted';
  setAt?: string;
  /** Who saved the value, while that account exists. */
  setBy?: { id: string; name?: string };
}

/** Who may run the agent, and so has it use its secrets. */
export interface AgentSecretAudience {
  public: boolean;
  users: number;
  groups: number;
  roles: number;
}

export interface AgentSecretsResponse {
  secrets: AgentSecret[];
  tools: AgentSecretTool[];
  audience: AgentSecretAudience;
  limits: { maxPerAgent: number; maxNoteLength: number };
}

export interface AgentSecretRequest {
  agentId: string;
  name: string;
}

/** Without a value, the one that is saved stays. Without `fields`, they stay as they are. */
export interface SaveAgentSecretRequest extends AgentSecretRequest {
  hosts: string[];
  uses: { coding: boolean; fields?: SaveAgentSecretFieldUse[] };
  note?: string;
  value?: string;
}

export interface SaveAgentSecretFieldUse extends Pick<AgentSecretFieldUse, 'tool' | 'field'> {
  /** Allows the server where it is now, after it changed. */
  renew?: true;
}

/** Why a request for a secret was refused. The client has a text for each. */
export type AgentSecretRefusal =
  | 'agent_not_found'
  | 'secret_not_found'
  | 'secrets_disabled'
  | 'invalid_request'
  | 'invalid_name'
  | 'invalid_value'
  | 'invalid_hosts'
  | 'invalid_tool'
  | 'hosts_needed'
  | 'note_too_long'
  | 'name_taken'
  | 'too_many_secrets'
  | 'values_too_long'
  | 'value_needed'
  | 'internal_error';

/**
 * A secret of an agent for which this person can save a value of their own. It is used where they
 * run the agent on their own computer.
 */
export interface OwnAgentSecret {
  agentId: string;
  /** Missing where the person can no longer open the agent. */
  agentName?: string;
  name: string;
  /** Where the value is sent. With a saved value, only the hosts that were there when it was saved. */
  hosts: string[];
  /** Hosts that an editor added since. The value goes there once the person saves it again. */
  newHosts?: string[];
  note?: string;
  setAt?: string;
}

export interface OwnAgentSecretsResponse {
  secrets: OwnAgentSecret[];
}

/** `hosts` are the ones the person was shown. */
export interface SaveOwnAgentSecretRequest extends AgentSecretRequest {
  value: string;
  hosts: string[];
}

export type TAgentsMap = Record<string, Agent | undefined>;

export type AgentCreateParams = {
  avatar_file?: File;
  sdk_runtime?: SdkRuntimeBinding | null;
  git_identity?: AgentGitIdentity;
  name?: string | null;
  description?: string | null;
  avatar?: AgentAvatar | null;
  file_ids?: string[];
  instructions?: string | null;
  /** Links these instructions to a native prompt group revision; `null` keeps inline text. */
  instructionsPrompt?: AgentInstructionsPrompt | null;
  tools?: Array<FunctionTool | string>;
  provider: AgentProvider;
  model: string | null;
  model_parameters: AgentModelParameters;
} & Pick<
  Agent,
  | 'agent_ids'
  | 'edges'
  | 'end_after_tools'
  | 'hide_sequential_outputs'
  | 'stateful_code_sessions'
  | 'stateful_code_environment'
  | 'code_environment_id'
  | 'code_environment_ids'
  | 'code_workspace_id'
  | 'code_additional_workspace_ids'
  | 'repositoryInstructions'
  | 'artifacts'
  | 'recursion_limit'
  | 'category'
  | 'support_contact'
  | 'conversation_starters'
  | 'tool_options'
  | 'skills'
  | 'skills_enabled'
  | 'skill_authoring_enabled'
  | 'skills_scope'
  | 'plugins'
  | 'subagents'
  | 'memory_scope'
  | 'memory_access'
  | 'text_only'
  | 'allow_parameter_overrides'
  | 'allow_caller_instructions'
  | 'visuals'
>;

export type AgentUpdateParams = {
  avatar_file?: File;
  /** Null removes the override and restores the system step limit. */
  recursion_limit?: number | null;
  sdk_runtime?: SdkRuntimeBinding | null;
  name?: string | null;
  description?: string | null;
  avatar?: AgentAvatar | null;
  file_ids?: string[];
  instructions?: string | null;
  /** Links these instructions to a native prompt group revision; `null` removes the link. */
  instructionsPrompt?: AgentInstructionsPrompt | null;
  tools?: Array<FunctionTool | string>;
  tool_resources?: AgentToolResources;
  provider?: AgentProvider;
  model?: string | null;
  model_parameters?: AgentModelParameters;
} & Pick<
  Agent,
  | 'agent_ids'
  | 'edges'
  | 'end_after_tools'
  | 'hide_sequential_outputs'
  | 'stateful_code_sessions'
  | 'stateful_code_environment'
  | 'code_environment_id'
  | 'code_environment_ids'
  | 'git_identity'
  | 'code_workspace_id'
  | 'code_additional_workspace_ids'
  | 'repositoryInstructions'
  | 'artifacts'
  | 'category'
  | 'support_contact'
  | 'conversation_starters'
  | 'tool_options'
  | 'skills'
  | 'skills_enabled'
  | 'skill_authoring_enabled'
  | 'skills_scope'
  | 'plugins'
  | 'subagents'
  | 'memory_scope'
  | 'memory_access'
  | 'text_only'
  | 'allow_parameter_overrides'
  | 'allow_caller_instructions'
  | 'visuals'
>;

/**
 * Sort modes for the marketplace agent list. `'newest'` is the marketplace's own default and
 * the client sends it explicitly: a request that names no mode gets the most-recently-edited
 * order `GET /api/agents` has always served, which the agent selector and the mention menu
 * rely on and which is not a marketplace mode.
 */
export type AgentSortOption = 'newest' | 'oldest' | 'popular' | 'author';

export type AgentListParams = {
  limit?: number;
  requiredPermission: number;
  category?: string;
  search?: string;
  cursor?: string;
  promoted?: 0 | 1;
  sort?: AgentSortOption;
  /** When 1, restrict results to agents authored by the requesting user. */
  mine?: 0 | 1;
};

export type AgentListResponse = {
  object: string;
  data: Agent[];
  first_id: string;
  last_id: string;
  has_more: boolean;
  after?: string;
};

export type AgentFile = {
  file_id: string;
  id?: string;
  temp_file_id?: string;
  bytes: number;
  created_at: number;
  filename: string;
  object: string;
  purpose: 'fine-tune' | 'fine-tune-results' | 'agents' | 'agents_output';
};

/** Display identity shared by saved agents and model-spec transcript targets. */
export type AgentDisplay = Pick<
  Agent,
  'id' | 'name' | 'provider' | 'model' | 'avatar' | 'runtime' | 'sdk_runtime'
>;
export type ModelSpecHandoffTarget = AgentDisplay;
