import { ContentTypes, getPendingToolInput, getPendingToolApproval } from 'librechat-data-provider';
import type { Agents, TMessage, ToolInputAnswer, StoredContentPart } from 'librechat-data-provider';
import type { AskUserQuestionPart } from './ask';
import { ASK_USER_QUESTION, isAskUserQuestionPart } from './ask';
import { isOAuthToolCallContent } from './steps/content';
import { own } from './parts/inputs';

const getToolCallId = (part: StoredContentPart | undefined): string =>
  part?.type === ContentTypes.TOOL_CALL
    ? ((part[ContentTypes.TOOL_CALL] as Agents.ToolCall | undefined)?.id ?? '')
    : '';

/** A tool-call value that may carry approval state and/or nested subagent content. */
type ToolCallWithApproval = Agents.ToolCall & {
  approval?: unknown;
  subagent_content?: StoredContentPart[];
};

/** What a call waits on: the reader's decision about it, or their answer to its tool. */
export const getCallPause = (
  toolCall: Pick<Agents.ToolCall, 'approval' | 'inputs' | 'output'> | undefined,
): { actionId: string } | undefined =>
  getPendingToolApproval(toolCall) ?? getPendingToolInput(toolCall);

/** Changes tool calls, also those of subagents. Returns the input when `change` left every call. */
function mapToolCallsIn(
  parts: StoredContentPart[],
  change: (toolCall: ToolCallWithApproval) => ToolCallWithApproval,
): StoredContentPart[] {
  let changed = false;
  const next = parts.map((part) => {
    if (part?.type !== ContentTypes.TOOL_CALL) return part;
    const toolCall = part[ContentTypes.TOOL_CALL] as ToolCallWithApproval | undefined;
    if (!toolCall) return part;
    let call = change(toolCall);
    if (Array.isArray(call.subagent_content)) {
      const nested = mapToolCallsIn(call.subagent_content, change);
      if (nested !== call.subagent_content) call = { ...call, subagent_content: nested };
    }
    if (call === toolCall) return part;
    changed = true;
    return { ...part, [ContentTypes.TOOL_CALL]: call } as StoredContentPart;
  });
  return changed ? next : parts;
}

function mapToolCalls(
  message: TMessage,
  change: (toolCall: ToolCallWithApproval) => ToolCallWithApproval,
): TMessage {
  if (!Array.isArray(message.content)) return message;
  const content = mapToolCallsIn(message.content, change);
  return content === message.content ? message : { ...message, content };
}

/** Puts the open question of each waiting call on it, after the ones it had answered before. */
function applyToolInput(
  message: TMessage,
  actionId: string,
  { requests }: Agents.ToolInputInterruptPayload,
): TMessage {
  const forms = new Map(requests.map((item) => [item.tool_call_id, item.request]));
  return mapToolCalls(message, (toolCall) => {
    const form = forms.get(toolCall.id ?? '');
    const inputs = toolCall.inputs ?? [];
    if (!form || toolCall.output || inputs.some((input) => input.actionId === actionId)) {
      return toolCall;
    }
    return { ...toolCall, inputs: [...inputs, { actionId, form }] };
  });
}

/** Writes the accepted answers onto the calls that asked. */
export const markToolInputs = (
  messages: TMessage[],
  actionId: string,
  answers: Readonly<Record<string, ToolInputAnswer>>,
): TMessage[] =>
  messages.map((message) =>
    mapToolCalls(message, (toolCall) => {
      const answer = own(answers, toolCall.id ?? '');
      if (!answer || !toolCall.inputs?.some((input) => input.actionId === actionId)) {
        return toolCall;
      }
      return {
        ...toolCall,
        inputs: toolCall.inputs.map((input) =>
          input.actionId === actionId ? { ...input, answer } : input,
        ),
      };
    }),
  );

/**
 * Tags one tool-call part with the pending action's approval when it matches an
 * `action_request` (joined by `tool_call_id`, NOT position) and is still unresolved.
 *
 * Recurses into a subagent's `subagent_content`: a tool paused INSIDE a subagent
 * lives there, not as a top-level part, so without this the approval never attaches
 * and the user gets no controls. Returns a NEW part only when something changed.
 */
function tagApprovalOnPart(
  part: StoredContentPart,
  actionId: string,
  requestByToolCallId: Map<string, Agents.ToolApprovalRequest>,
  reviewByToolCallId: Map<string, Agents.ToolReviewConfig>,
): { part: StoredContentPart; changed: boolean } {
  if (part?.type !== ContentTypes.TOOL_CALL) {
    return { part, changed: false };
  }
  const toolCall = part[ContentTypes.TOOL_CALL] as ToolCallWithApproval | undefined;
  if (!toolCall) {
    return { part, changed: false };
  }

  let nextToolCall = toolCall;
  let changed = false;

  // Descend into nested subagent tool calls first.
  if (Array.isArray(toolCall.subagent_content) && toolCall.subagent_content.length > 0) {
    let nestedChanged = false;
    const nextNested = toolCall.subagent_content.map((nestedPart) => {
      const res = tagApprovalOnPart(nestedPart, actionId, requestByToolCallId, reviewByToolCallId);
      if (res.changed) {
        nestedChanged = true;
      }
      return res.part;
    });
    if (nestedChanged) {
      nextToolCall = { ...nextToolCall, subagent_content: nextNested };
      changed = true;
    }
  }

  // Tag this call itself when it's one of the paused requests and still unresolved
  // (an `output` means the pause already resolved, so leave it alone).
  const toolCallId = getToolCallId(part);
  const request = toolCallId ? requestByToolCallId.get(toolCallId) : undefined;
  if (request && (nextToolCall.output?.length ?? 0) === 0) {
    const reviewConfig = reviewByToolCallId.get(toolCallId);
    nextToolCall = {
      ...nextToolCall,
      // A PreToolUse hook may replace the model's original args before asking.
      // The interrupt payload is authoritative so the reviewer sees, edits, and
      // approves the same arguments the resumed tool will actually execute.
      args: request.arguments,
      approval: {
        actionId,
        allowed_decisions: reviewConfig?.allowed_decisions ?? [],
        remember_scope: reviewConfig?.remember_scope,
        remember_unavailable: reviewConfig?.remember_unavailable,
        description: request.description,
        ...(reviewConfig?.allow_always === true && { allow_always: true }),
      },
    };
    changed = true;
  }

  if (!changed) {
    return { part, changed: false };
  }
  return {
    part: { ...part, [ContentTypes.TOOL_CALL]: nextToolCall } as StoredContentPart,
    changed: true,
  };
}

/**
 * Maps a tool-approval pending action onto a message's tool-call content parts,
 * including tool calls nested inside subagents (see {@link tagApprovalOnPart}).
 *
 * Returns a NEW message only when something changed (referential stability lets
 * React bail out of needless re-renders); otherwise the original is returned.
 */
function applyToolApproval(
  message: TMessage,
  actionId: string,
  payload: Agents.ToolApprovalInterruptPayload,
): TMessage {
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) {
    return message;
  }

  const reviewByToolCallId = new Map<string, Agents.ToolReviewConfig>();
  for (const config of payload.review_configs) {
    reviewByToolCallId.set(config.tool_call_id, config);
  }
  const requestByToolCallId = new Map<string, Agents.ToolApprovalRequest>();
  for (const requestItem of payload.action_requests) {
    requestByToolCallId.set(requestItem.tool_call_id, requestItem);
  }

  let changed = false;
  const nextContent = content.map((part) => {
    const res = tagApprovalOnPart(part, actionId, requestByToolCallId, reviewByToolCallId);
    if (res.changed) {
      changed = true;
    }
    return res.part;
  });

  if (!changed) {
    return message;
  }
  return { ...message, content: nextContent };
}

/**
 * Appends (or refreshes) an ask-user-question content part for the pending
 * action. Idempotent: replaces an existing part with the same `actionId` rather
 * than stacking duplicates on reconnect/replay.
 */
function applyAskUserQuestion(
  message: TMessage,
  actionId: string,
  payload: Agents.AskUserQuestionInterruptPayload,
): TMessage {
  const content = Array.isArray(message.content) ? message.content : [];
  const askPart: AskUserQuestionPart = {
    type: ASK_USER_QUESTION,
    [ASK_USER_QUESTION]: {
      actionId,
      question: payload.question,
      ...(payload.questions != null && { questions: payload.questions }),
      ...(payload.tool_call_id != null && { tool_call_id: payload.tool_call_id }),
    },
  };

  const existingIdx = content.findIndex(
    (part) => isAskUserQuestionPart(part) && part[ASK_USER_QUESTION].actionId === actionId,
  );
  if (existingIdx >= 0) {
    const nextContent = [...content];
    nextContent[existingIdx] = askPart;
    return { ...message, content: nextContent };
  }
  // The pause occupies the next model slot; OAuth prompts stay outside that index space.
  const oauthIndex = content.findIndex(isOAuthToolCallContent);
  const nextContent = [...content];
  nextContent.splice(oauthIndex < 0 ? nextContent.length : oauthIndex, 0, askPart);
  return { ...message, content: nextContent };
}

/**
 * Applies a {@link Agents.PendingAction} onto the target response message,
 * dispatching on the interrupt type. Pure: returns a new message only when the
 * mapping actually changed something.
 */
export function applyPendingAction(
  message: TMessage,
  pendingAction: Agents.PendingAction,
): TMessage {
  const { payload, actionId } = pendingAction;
  if (payload.type === 'tool_approval') {
    return applyToolApproval(message, actionId, payload);
  }
  if (payload.type === 'ask_user_question') {
    return applyAskUserQuestion(message, actionId, payload);
  }
  if (payload.type === 'tool_input') {
    return applyToolInput(message, actionId, payload);
  }
  return message;
}

/**
 * Counts the tool-call content parts already tagged with this action's approval or
 * question, i.e. how many of the calls it names have rendered and been mapped. A multi-tool pause can render its sibling cards across several
 * frames, so the SSE retry compares this against the number of calls to know
 * whether EVERY paused call is tagged yet.
 */
export function countTaggedApprovalParts(message: TMessage, actionId: string): number {
  const content = message.content;
  if (!Array.isArray(content)) {
    return 0;
  }
  const countIn = (parts: StoredContentPart[]): number => {
    let count = 0;
    for (const part of parts) {
      if (part?.type !== ContentTypes.TOOL_CALL) {
        continue;
      }
      const toolCall = part[ContentTypes.TOOL_CALL] as ToolCallWithApproval | undefined;
      if (
        (toolCall?.approval as { actionId?: string } | undefined)?.actionId === actionId ||
        toolCall?.inputs?.some((input) => input.actionId === actionId)
      ) {
        count += 1;
      }
      // Nested subagent tool calls count too, so the retry loop's "all tagged" check
      // is reachable for a tool paused inside a subagent.
      if (Array.isArray(toolCall?.subagent_content)) {
        count += countIn(toolCall.subagent_content);
      }
    }
    return count;
  };
  return countIn(content);
}

/**
 * Resolves the assistant response message a pending action targets within
 * `messages`. Returns the index, or -1 when the assistant placeholder isn't present
 * yet (the caller retries on the next frame).
 *
 * Only ever matches an ASSISTANT message. The `responseMessageId` for a fresh turn
 * is the user message id with a trailing underscore (`<userMsg>_`), so a naive
 * underscore-strip would resolve to the just-created USER message before the
 * assistant placeholder exists, appending the prompt to the wrong bubble and never
 * triggering the retry. Matching strictly on assistant messages avoids that.
 */
export function findPendingActionMessageIndex(
  messages: TMessage[],
  pendingAction: Agents.PendingAction,
): number {
  const isAssistant = (message: TMessage | undefined) => message?.isCreatedByUser === false;
  const { responseMessageId } = pendingAction;
  if (responseMessageId) {
    // When the id is provided, ONLY an exact assistant match counts. A miss means the
    // assistant placeholder for this turn hasn't been inserted yet; return -1 so the
    // caller retries on the next frame. Falling back to the last assistant here would
    // attach the prompt/approval to a PRIOR reply (applyAskUserQuestion always appends),
    // and the retry would never run. The id is the in-flight response, so once it renders
    // the retry resolves it.
    return messages.findIndex(
      (message) => message.messageId === responseMessageId && isAssistant(message),
    );
  }
  /** No responseMessageId: best-effort to the last assistant (the in-flight placeholder). */
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isAssistant(messages[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * True when the part carries an unresolved tool approval or an open question of its
 * tool, directly or nested in subagent content. Collapsed disclosure bodies retain instead of
 * unmounting while this holds, because `ToolApproval` owns unsent local
 * edit/respond/reason state that an unmount would discard. The stream does not bring back an answer
 * sent from here, so `isAnswered` tells which questions are settled already.
 */
export function hasPendingApprovalInPart(
  part: StoredContentPart,
  isAnswered?: (actionId: string) => boolean,
): boolean {
  if (part.type !== ContentTypes.TOOL_CALL) {
    return false;
  }
  const toolCall = part[ContentTypes.TOOL_CALL] as ToolCallWithApproval | undefined;
  if (!toolCall) {
    return false;
  }
  const pause = getCallPause(toolCall);
  if (pause != null && !isAnswered?.(pause.actionId)) {
    return true;
  }
  return (
    Array.isArray(toolCall.subagent_content) &&
    toolCall.subagent_content.some((nested) => hasPendingApprovalInPart(nested, isAnswered))
  );
}

/** The request a reply is drawn waiting on: its question, or a tool call's approval at any depth. */
export function findPauseActionId(content: StoredContentPart[] | undefined): string | null {
  for (let i = (content?.length ?? 0) - 1; i >= 0; i--) {
    const part = content?.[i];
    if (isAskUserQuestionPart(part)) {
      return part[ASK_USER_QUESTION].actionId;
    }
    if (part?.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const toolCall = part[ContentTypes.TOOL_CALL] as ToolCallWithApproval | undefined;
    const actionId =
      getCallPause(toolCall)?.actionId ?? findPauseActionId(toolCall?.subagent_content);
    if (actionId) {
      return actionId;
    }
  }
  return null;
}

/** A tool call without the approval or question still waiting on it, at any subagent depth. */
function closeApprovalOnPart(part: StoredContentPart): StoredContentPart {
  if (part?.type !== ContentTypes.TOOL_CALL) {
    return part;
  }
  const toolCall = part[ContentTypes.TOOL_CALL] as ToolCallWithApproval | undefined;
  if (!toolCall) {
    return part;
  }

  let next = toolCall;
  const nested = toolCall.subagent_content;
  if (Array.isArray(nested)) {
    const closed = nested.map(closeApprovalOnPart);
    if (closed.some((item, index) => item !== nested[index])) {
      next = { ...next, subagent_content: closed };
    }
  }
  if (getPendingToolApproval(toolCall) != null) {
    const { approval: _approval, ...call } = next;
    next = call;
  }
  if (getPendingToolInput(toolCall) != null) {
    next = { ...next, inputs: next.inputs?.slice(0, -1) };
  }
  return next === toolCall
    ? part
    : ({ ...part, [ContentTypes.TOOL_CALL]: next } as StoredContentPart);
}

/**
 * Takes back what {@link applyPendingAction} added, for a run that ended before the pause was
 * answered: the question cards and the approval controls, which could only be refused from then
 * on. What is left is the record a reload shows. Returns the input when nothing was waiting.
 */
export function closePendingPause(messages: TMessage[]): TMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    const content = message.content;
    if (!Array.isArray(content)) {
      return message;
    }
    const closed = content.filter((part) => !isAskUserQuestionPart(part)).map(closeApprovalOnPart);
    const same =
      closed.length === content.length && closed.every((part, index) => part === content[index]);
    if (same) {
      return message;
    }
    changed = true;
    return { ...message, content: closed };
  });
  return changed ? next : messages;
}

/**
 * True while a standard tool call waits on a sign-in. A step the run already
 * closed can never be waiting, whatever its progress says: `ToolCall` hides
 * the sign-in button on a terminal status, so counting it as pending would
 * show a trust warning with no authentication action behind it.
 */
export function hasPendingAuthInPart(part: StoredContentPart): boolean {
  if (part.type !== ContentTypes.TOOL_CALL) {
    return false;
  }
  const toolCall = part[ContentTypes.TOOL_CALL];
  if (!toolCall || !('args' in toolCall) || toolCall.runStepStatus != null) {
    return false;
  }
  const standardToolCall = toolCall as Agents.ToolCall & { progress?: number };
  return (
    typeof standardToolCall.auth === 'string' &&
    standardToolCall.auth.length > 0 &&
    (standardToolCall.progress ?? 0.1) < 1
  );
}

/** A tool call that may hold a subagent's own tool calls, where a paused tool can live. */
type NestedToolCall = Agents.ToolCall & { subagent_content?: StoredContentPart[] };

/**
 * Writes the submitted decisions onto matching calls of `actionId`, descending into
 * subagent calls the way the pause was tagged. Returns the new parts, or nothing when none matched.
 */
const markApprovalIn = (
  parts: StoredContentPart[],
  actionId: string,
  decisions: ReadonlyMap<string, Agents.ToolApprovalResolution>,
): StoredContentPart[] | undefined => {
  let next: StoredContentPart[] | undefined;
  parts.forEach((part, index) => {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      return;
    }
    const toolCall = part.tool_call as NestedToolCall | undefined;
    if (!toolCall) {
      return;
    }
    let marked = toolCall;
    const nested = Array.isArray(toolCall.subagent_content)
      ? markApprovalIn(toolCall.subagent_content, actionId, decisions)
      : undefined;
    if (nested) {
      marked = { ...marked, subagent_content: nested };
    }
    const decision = decisions.get(toolCall.id ?? '');
    if (decision && 'approval' in toolCall && toolCall.approval?.actionId === actionId) {
      const approval = {
        ...toolCall.approval,
        decision: decision.decision,
        reason: decision.decision === 'reject' ? decision.reason : undefined,
      };
      if (approval.reason === undefined) {
        /** A changed decision shows only its own reason. */
        delete approval.reason;
      }
      marked = { ...marked, approval };
    }
    if (marked === toolCall) {
      return;
    }
    next ??= [...parts];
    next[index] = { ...part, tool_call: marked } as StoredContentPart;
  });
  return next;
};

const collectApprovals = (
  parts: StoredContentPart[],
  found: Map<string, Map<string, Agents.ToolApprovalResolution>>,
): void => {
  for (const part of parts) {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call = part.tool_call as NestedToolCall | undefined;
    if (Array.isArray(call?.subagent_content)) {
      collectApprovals(call.subagent_content, found);
    }
    if (!call?.id || !call.approval?.decision) {
      continue;
    }
    const { actionId, decision, reason } = call.approval;
    const decisions = found.get(actionId) ?? new Map<string, Agents.ToolApprovalResolution>();
    decisions.set(call.id, { tool_call_id: call.id, decision, reason });
    found.set(actionId, decisions);
  }
};

/** Copies the decisions in `decided` onto the same calls of `parts`, or nothing without any. */
export const takeApprovals = (
  parts: StoredContentPart[],
  decided: StoredContentPart[],
): StoredContentPart[] | undefined => {
  const found = new Map<string, Map<string, Agents.ToolApprovalResolution>>();
  collectApprovals(decided, found);
  let next: StoredContentPart[] | undefined;
  for (const [actionId, decisions] of found) {
    next = markApprovalIn(next ?? parts, actionId, decisions) ?? next;
  }
  return next;
};

/** Writes the batch onto calls tagged for this action. */
export const markApproval = (
  messages: TMessage[],
  actionId: string,
  resolutions: readonly Agents.ToolApprovalResolution[],
): TMessage[] | undefined => {
  const decisions = new Map(resolutions.map((item) => [item.tool_call_id, item]));
  let changed = false;
  const next = messages.map((message) => {
    const content = message.content
      ? markApprovalIn(message.content, actionId, decisions)
      : undefined;
    if (!content) {
      return message;
    }
    changed = true;
    return { ...message, content };
  });
  return changed ? next : undefined;
};
