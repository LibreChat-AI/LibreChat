import { logger } from '@librechat/data-schemas';
import { GraphEvents, createContentAggregator } from '@librechat/agents';
import { Constants, ContentTypes, isFailedToolOutput } from 'librechat-data-provider';
import type {
  Agents,
  TSkillLearningStamp,
  SubagentIdentity,
  TSteerAppliedEvent,
  TMessageContentParts,
} from 'librechat-data-provider';
import type { SubagentActivityUpdateEvent } from './subagentActivity';
import type { ToolTimingAdapter } from './toolTiming';
import { captureSubagentIdentity } from './subagentIdentity';
import { getSafeErrorMetadata } from '~/utils/errors';

type SubagentAggregator = ReturnType<typeof createContentAggregator>;
type AggregateInput = Parameters<SubagentAggregator['aggregateContent']>[0];

/** What a run buffered for one child: its content, and who it ran as once an update said so. */
export type SubagentBuffer = Pick<SubagentAggregator, 'contentParts'> & {
  subagentIdentity?: SubagentIdentity;
  /** Calls that were open when the run paused, and finished in the run that goes on after it. */
  settled?: TMessageContentParts[];
};

/** What the children of a run did, by the id of the call that started each. */
export type SubagentBuffers = Map<string, SubagentAggregator & SubagentBuffer>;

type SubagentCall = {
  id?: string;
  name?: string;
  args?: string | object;
  output?: unknown;
  subagentIdentity?: SubagentIdentity;
  subagent_content?: TMessageContentParts[];
};

/** A part of an answer, as far as finding the calls among them needs it. */
type AnswerPart = { type?: string; text?: unknown; [ContentTypes.TOOL_CALL]?: SubagentCall };

const callOf = (part: AnswerPart): SubagentCall | undefined =>
  part.type === ContentTypes.TOOL_CALL ? part[ContentTypes.TOOL_CALL] : undefined;

/**
 * Adds what a child did after its run was resumed to what it had done before the pause. A call
 * that was open then and is reported again keeps its place, and whatever the new report leaves
 * out: its arguments, the answer it was given, and the activity of a child of its own.
 */
function continueContent(
  before: TMessageContentParts[],
  after: TMessageContentParts[],
): TMessageContentParts[] {
  const parts = [...before];
  for (const part of after) {
    const call = callOf(part);
    const open = call?.id ? before.map(callOf).find((former) => former?.id === call.id) : undefined;
    if (call == null || open == null) {
      parts.push(part);
      continue;
    }
    Object.assign(
      open,
      Object.fromEntries(Object.entries(call).filter(([, value]) => value != null && value !== '')),
    );
  }
  return parts;
}

/** The calls of `content` that hold the activity of a subagent, at any depth, by their id. */
function collectActivity(content: readonly (TMessageContentParts | undefined)[] = []) {
  const calls = new Map<string, SubagentCall>();
  const pending = [content];
  for (let index = 0; index < pending.length; index++) {
    for (const part of pending[index]) {
      const call = part && callOf(part);
      if (!call?.id || !Array.isArray(call.subagent_content)) continue;
      calls.set(call.id, call);
      pending.push(call.subagent_content);
    }
  }
  return calls;
}

/**
 * Moves each buffered child onto the `subagent` call that started it, as `subagentIdentity` and
 * `subagent_content`, so a reload shows who ran and what they did. A child's own content can hold
 * calls of its own, so each attached transcript is searched in turn: a call made from inside a
 * subagent keeps its child the same way a call in the reply does. A buffer is attached once and
 * the rest, whose call never appeared, is dropped.
 *
 * `before` is what the turn held when it paused. The result of a call replaces its part, so the
 * activity from before the pause is taken from there.
 */
export function attachSubagentContent(
  content: readonly (AnswerPart | undefined)[] | undefined,
  buffers: Map<string, SubagentBuffer> | undefined,
  onError?: (toolCallId: string, error: unknown) => void,
  before?: readonly (TMessageContentParts | undefined)[],
): void {
  const former = collectActivity(before);
  if (!Array.isArray(content) || (!buffers?.size && former.size === 0)) {
    return;
  }
  const pending: (readonly (AnswerPart | undefined)[])[] = [content];
  for (let index = 0; index < pending.length; index++) {
    for (const part of pending[index]) {
      const call = part && callOf(part);
      if (call?.name !== Constants.SUBAGENT || !call.id) {
        continue;
      }
      const buffer = buffers?.get(call.id);
      const earlier = former.get(call.id);
      buffers?.delete(call.id);
      former.delete(call.id);
      try {
        const identity = buffer?.subagentIdentity ?? earlier?.subagentIdentity;
        if (identity != null) {
          call.subagentIdentity = identity;
        }
        /** The aggregator's array is sparse: slots that never received content are holes. */
        const parts = [
          ...(buffer?.settled ?? []),
          ...(Array.isArray(buffer?.contentParts)
            ? (buffer.contentParts.filter((entry) => entry != null) as TMessageContentParts[])
            : []),
        ];
        const started = call.subagent_content ?? earlier?.subagent_content;
        if (started != null) {
          call.subagent_content = continueContent(started, parts);
        } else if (parts.length > 0) {
          call.subagent_content = parts;
        }
        if (call.subagent_content != null) {
          pending.push(call.subagent_content);
        }
      } catch (error) {
        onError?.(call.id, error);
      }
    }
  }
  buffers?.clear();
}

/** Everything a buffer holds, in order: what finished from before a pause comes first. */
const bufferedParts = ({ settled = [], contentParts }: SubagentBuffer): TMessageContentParts[] => [
  ...settled,
  ...(contentParts.filter((part) => part != null) as TMessageContentParts[]),
];

/** A copy of what the children did so far, without the state that is only needed while they run. */
export function copySubagentBuffers(
  buffers: ReadonlyMap<string, SubagentBuffer>,
): Map<string, SubagentBuffer> {
  const copies = new Map<string, SubagentBuffer>();
  for (const [callId, buffer] of buffers) {
    const { subagentIdentity } = buffer;
    const contentParts = structuredClone(bufferedParts(buffer));
    copies.set(callId, { ...(subagentIdentity && { subagentIdentity }), contentParts });
  }
  return copies;
}

/** A finished call of an answer. For a subagent's, with who ran and what they did. */
export type FinishedCall = Pick<SubagentCall, 'subagentIdentity' | 'subagent_content'> & {
  id: string;
  name: string;
  args: string;
  output: string;
  /** Without it, a chat shows a call that is no longer streamed as cancelled. */
  runStepStatus: 'completed' | 'failed';
};

/** What an answer wrote and which calls it finished, in the order it did so. */
export type FinishedPart =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; tool_call: FinishedCall };

/** The text and the finished calls of an answer, those of subagents with their activity. Changes
 *  neither input. A call without a result has not run here: its caller runs it, or the run ended. */
export function collectFinished(
  content: readonly (AnswerPart | undefined)[],
  buffers: ReadonlyMap<string, SubagentBuffer>,
): FinishedPart[] {
  const parts: FinishedPart[] = [];
  for (const part of content) {
    if (part?.type === ContentTypes.TEXT && typeof part.text === 'string' && part.text) {
      parts.push({ type: 'text', text: part.text });
    }
    const call = part && callOf(part);
    if (!call?.id || !call.name || typeof call.output !== 'string') continue;
    const { id, name, args = '', output } = call;
    parts.push({
      type: 'tool_call',
      tool_call: {
        id,
        name,
        args: typeof args === 'string' ? args : JSON.stringify(args),
        output,
        runStepStatus: isFailedToolOutput(output) ? 'failed' : 'completed',
      },
    });
  }
  attachSubagentContent(parts, copySubagentBuffers(buffers));
  return parts;
}

/** Adds what the children did after a pause to what they had done before it. */
export function joinSubagentBuffers(
  before: ReadonlyMap<string, SubagentBuffer>,
  after: ReadonlyMap<string, SubagentBuffer>,
): Map<string, SubagentBuffer> {
  const joined = copySubagentBuffers(before);
  for (const [callId, buffer] of copySubagentBuffers(after)) {
    const former = joined.get(callId);
    joined.set(callId, {
      ...former,
      ...buffer,
      contentParts: former
        ? continueContent(bufferedParts(former), bufferedParts(buffer))
        : buffer.contentParts,
    });
  }
  return joined;
}

/** The calls from the first of `parts` down to `id`, whose activity is saved on each of them. */
function traceCall(
  parts: readonly (AnswerPart | undefined)[] | undefined,
  id: string,
): string[] | undefined {
  for (const part of parts ?? []) {
    const call = part && callOf(part);
    if (!call?.id) continue;
    if (call.id === id) return [id];
    const below = traceCall(call.subagent_content, id);
    if (below) return [call.id, ...below];
  }
}

/**
 * The calls from the reply down to `id`, through however many subagents. A call that is found
 * nowhere is one of the reply itself.
 */
function findCallPath(
  id: string,
  content: readonly (AnswerPart | undefined)[] = [],
  buffers: ReadonlyMap<string, SubagentBuffer> = new Map(),
): string[] {
  const open = new Map(buffers);
  let path = [id];
  for (;;) {
    const [first, ...rest] = path;
    const own = traceCall(content, first);
    if (own) return [...own, ...rest];
    open.delete(first);
    let above: string[] | undefined;
    for (const [key, buffer] of open) {
      const held = traceCall(bufferedParts(buffer), first);
      if (!held) continue;
      above = [key, ...held];
      break;
    }
    if (!above) return path;
    path = [...above, ...rest];
  }
}

/** Adds the calls that led to a subagent's question, from the reply on. Leaves other pauses alone. */
export function locateToolInputs(
  payload: Agents.HumanInterruptPayload,
  content: TMessageContentParts[],
  buffers?: ReadonlyMap<string, SubagentBuffer>,
): Agents.HumanInterruptPayload {
  const id = payload.type === 'tool_input' && payload.subagent?.parent_tool_call_id;
  if (!id) return payload;
  const path = findCallPath(id, content, buffers);
  return { ...payload, subagent: { ...payload.subagent, path } };
}

type PausedContent = { aggregatedContent?: (TMessageContentParts | undefined)[] };

/** The answer that was saved when its run paused. */
type SavedAnswer = { conversationId: string; messageId?: string; user: string };

/**
 * Gives the calls of a paused answer the activity of their subagents back. It is attached when the
 * answer is saved, so content that is rebuilt from the stream, as on another server, lacks it.
 * The saved answer is read only when a `subagent` call has no activity. A failed read throws,
 * because a run that went on would later save the answer without the activity it holds.
 */
export async function restoreSubagentContent<T extends PausedContent>(
  state: T | null | undefined,
  { messageId, conversationId, user }: SavedAnswer,
  getMessages: (
    filter: Required<SavedAnswer>,
    select: string,
  ) => Promise<{ content?: unknown }[] | null | undefined>,
): Promise<T | null | undefined> {
  const lacks = (part: TMessageContentParts | undefined): boolean => {
    const call = part && callOf(part);
    return call?.name === Constants.SUBAGENT && !!call.id && call.subagent_content == null;
  };
  if (!messageId || !state?.aggregatedContent?.some(lacks)) return state;
  const [saved] = (await getMessages({ messageId, conversationId, user }, 'content')) ?? [];
  const former = collectActivity(Array.isArray(saved?.content) ? saved.content : []);
  if (former.size === 0) return state;
  const aggregatedContent = state.aggregatedContent.map((part) => {
    if (part?.type !== ContentTypes.TOOL_CALL || !lacks(part)) return part;
    const before = former.get(part.tool_call.id ?? '');
    if (!before) return part;
    const { subagentIdentity, subagent_content } = before;
    const activity = { ...(subagentIdentity && { subagentIdentity }), subagent_content };
    return { ...part, tool_call: { ...part.tool_call, ...activity } };
  });
  return { ...state, aggregatedContent };
}

/**
 * What the execute handler recorded about a call, by tool call id: the skill a `skill` call
 * loaded, or the learning stamp of a skill edit.
 */
export interface SkillCallRecord {
  stepId?: string;
  skillId?: string;
  skillLearning?: TSkillLearningStamp;
}
type SkillCalls = ReadonlyMap<string, SkillCallRecord>;
type SkillTarget = { id?: string; skillId?: string; skillLearning?: TSkillLearningStamp };

/** The aggregated call `id`: its step's slot when that holds it, otherwise whichever slot it
 *  landed in, since a step carrying several calls keeps the rest after its first. */
function findCall(
  parts: readonly unknown[] | null | undefined,
  index: number | undefined,
  id: string,
): SkillTarget | undefined {
  const at = (slot: number) =>
    (parts?.[slot] as { tool_call?: SkillTarget } | null | undefined)?.tool_call;
  if (index != null && at(index)?.id === id) {
    return at(index);
  }
  for (let slot = 0; slot < (parts?.length ?? 0); slot++) {
    if (at(slot)?.id === id) {
      return at(slot);
    }
  }
  return undefined;
}

/**
 * Stamps what the handler recorded (the skill a `skill` call loaded, or a skill edit's learning
 * stamp) on the completion event's tool call (streamed) and on its aggregated part (persisted):
 * the SDK's aggregator rebuilds the part from the fields it knows, so the part needs its own
 * copy. Records stay for the run, since every completion of a step rebuilds its part. A call the
 * handler did not record, or a record from another step, is left untouched.
 */
export function stampSkillId(
  skillCalls: SkillCalls | null | undefined,
  result: { id?: unknown; tool_call?: SkillTarget } | null | undefined,
  parts?: readonly unknown[] | null,
  index?: number,
): void {
  const call = result?.tool_call;
  const record = call?.id == null ? undefined : skillCalls?.get(call.id);
  if (call?.id == null || record == null) {
    return;
  }
  if (record.stepId != null && record.stepId !== result?.id) {
    return;
  }
  const part = findCall(parts, index, call.id);
  for (const target of part != null ? [call, part] : [call]) {
    if (record.skillId != null) {
      target.skillId = record.skillId;
    }
    if (record.skillLearning != null) {
      target.skillLearning = record.skillLearning;
    }
  }
}

function subagentPhaseToGraphEvent(event: SubagentActivityUpdateEvent): GraphEvents | null {
  switch (event?.phase) {
    case 'run_step':
      // Tool-execute batch requests share this phase but are not run steps.
      return (event.data as Agents.RunStep | undefined)?.stepDetails
        ? GraphEvents.ON_RUN_STEP
        : null;
    case 'run_step_delta':
      return GraphEvents.ON_RUN_STEP_DELTA;
    case 'run_step_completed':
      return GraphEvents.ON_RUN_STEP_COMPLETED;
    case 'message_delta':
      return GraphEvents.ON_MESSAGE_DELTA;
    case 'reasoning_delta':
      return GraphEvents.ON_REASONING_DELTA;
    default:
      return null;
  }
}

/**
 * Consume already-public child updates; host indices already include steering offsets. A child's
 * completed `skill` call gets the id its handler recorded in the run's `skillCalls`, on the update
 * sent on and on the buffered part.
 */
export function feedSubagentAggregator(
  aggregator: SubagentAggregator & Pick<SubagentBuffer, 'settled'>,
  event: SubagentActivityUpdateEvent,
  applyChildTiming: ToolTimingAdapter['child'],
  run?: { skillCalls?: SkillCalls } | null,
): void {
  if (event.phase === 'steer_applied') {
    const data = event.data as TSteerAppliedEvent | undefined;
    if (
      data != null &&
      Number.isSafeInteger(data.index) &&
      data.index >= 0 &&
      data.part?.type === ContentTypes.STEER
    ) {
      // Seed, do not splice: the SDK observes this slot on its next allocation.
      aggregator.contentParts[data.index] = data.part;
    }
  }
  const graphEvent = subagentPhaseToGraphEvent(event);
  if (graphEvent === GraphEvents.ON_RUN_STEP_COMPLETED) {
    const result = (event.data as { result?: Agents.ToolEndEvent } | undefined)?.result;
    if (result?.tool_call?.id && !aggregator.stepMap.has(result.id)) {
      /** Its step began before the pause, so this buffer never saw it and would drop the result. */
      const parts = (aggregator.settled ??= []);
      parts.push({ type: ContentTypes.TOOL_CALL, tool_call: result.tool_call });
      stampSkillId(run?.skillCalls, result, parts, parts.length - 1);
      return;
    }
  }
  if (graphEvent) {
    aggregator.aggregateContent({ event: graphEvent, data: event.data as AggregateInput['data'] });
  }
  applyChildTiming(aggregator, event);
  if (!graphEvent) return;

  if (graphEvent === GraphEvents.ON_RUN_STEP_COMPLETED) {
    const result = (event.data as { result?: Agents.ToolEndEvent } | undefined)?.result;
    const index = aggregator.stepMap.get(result?.id ?? '')?.index;
    stampSkillId(run?.skillCalls, result, aggregator.contentParts, index);
    return;
  }

  // Restore host routing metadata omitted by the SDK's public tool projection.
  const data = event.data as Agents.RunStep | undefined;
  const toolCalls =
    data?.stepDetails?.type === 'tool_calls' ? (data.stepDetails.tool_calls ?? []) : [];
  const stepIndex = aggregator.stepMap.get(data?.id ?? '')?.index;
  if (stepIndex == null || !Number.isInteger(stepIndex)) return;
  for (let index = 0; index < toolCalls.length; index++) {
    const source = toolCalls[index];
    const part = aggregator.contentParts[stepIndex + index];
    const target = part && 'tool_call' in part ? part.tool_call : undefined;
    if (
      target?.id === source?.id &&
      'mcpServerName' in source &&
      typeof source.mcpServerName === 'string'
    ) {
      target.mcpServerName = source.mcpServerName;
    }
  }
}

/** Names the MCP server of each call that an update of a child brings, as its own agent knows it. */
export function nameSubagentServers(
  event: SubagentActivityUpdateEvent | null | undefined,
  resolveServer?: ((toolName: string, agentId?: string) => string | undefined) | null,
): void {
  const member = event?.memberAgentId;
  const agentId =
    typeof member === 'string' && member.trim() !== '' ? member : event?.subagentAgentId;
  const data = event?.data as
    | { stepDetails?: { tool_calls?: (UpdatedCall | null | undefined)[] } }
    | undefined;
  for (const call of data?.stepDetails?.tool_calls ?? []) {
    const name = call?.name ?? call?.function?.name;
    if (call == null || typeof name !== 'string') continue;
    call.name ??= name;
    const server = resolveServer?.(name, agentId);
    if (server) call.mcpServerName = server;
  }
}

type UpdatedCall = { name?: string; function?: { name?: string }; mcpServerName?: string };

/** Adds an update of a child to the buffer of the call that started it. Must not throw: the answer
 *  goes on without it. */
export function bufferSubagentUpdate(
  buffers: SubagentBuffers,
  event: SubagentActivityUpdateEvent | null | undefined,
  applyChildTiming: ToolTimingAdapter['child'],
  run?: { skillCalls?: SkillCalls } | null,
): void {
  const callId = event?.parentToolCallId;
  if (!event || !callId) return;
  let buffer = buffers.get(callId);
  if (!buffer) {
    buffer = createContentAggregator();
    buffers.set(callId, buffer);
  }
  try {
    captureSubagentIdentity(buffer, event);
    feedSubagentAggregator(buffer, event, applyChildTiming, run);
  } catch (error) {
    logger.warn(
      `[ON_SUBAGENT_UPDATE] Failed to aggregate phase "${event.phase}" for tool_call ${callId}`,
      getSafeErrorMetadata(error),
    );
  }
}
