import { readToolInputAnswer } from 'librechat-data-provider';
import type { Agents, ToolInputAnswer, TMessageContentParts } from 'librechat-data-provider';
import type { EventHandler, ToolExecuteBatchRequest } from '@librechat/agents';
import type { TextContentFragment } from '~/protection/types';
import { extractMessageContent } from '~/protection/adapters/messages';
import { extractChatContent } from '~/protection/adapters/chat';

/** `inputs`, a call, `replies`, a question, `content`, a field, its choices. */
const MAX_ANSWER_DEPTH = 7;

/** A batch whose tools may ask the person something. */
export interface AskingToolBatchRequest extends ToolExecuteBatchRequest {
  mayAsk?: true;
}

/**
 * Marks the batches that can wait for a person: those of the run's own agents, and of subagents
 * the run waits for. A subagent in the background has a hook session of its own, and nobody to
 * ask, so its calls are told that nobody can answer.
 */
export function askingToolHandler(handler: EventHandler): EventHandler {
  return {
    handle: (event, data: ToolExecuteBatchRequest, metadata, graph) => {
      const child = data.executionContext;
      const batch: AskingToolBatchRequest =
        child == null || child.hookSessionId === child.rootRunId ? { ...data, mayAsk: true } : data;
      return handler.handle(event, batch, metadata, graph);
    },
  };
}

export interface ToolInputResumeValue {
  type: 'tool_input';
  id: string;
  answers: Record<string, ToolInputAnswer>;
}

export const isToolInputResume = (value: unknown): value is ToolInputResumeValue =>
  value != null && typeof value === 'object' && 'type' in value && value.type === 'tool_input';

/** Reads one answer for each waiting call. Anything missing, unknown or invalid refuses them all. */
export function resolveToolInputResume(
  payload: Agents.ToolInputInterruptPayload,
  inputs: unknown,
): { resumeValue: ToolInputResumeValue } | { status: 400; error: string; invalid?: string[] } {
  if (inputs == null || typeof inputs !== 'object' || Array.isArray(inputs)) {
    return { status: 400, error: 'Every waiting tool call must be answered' };
  }
  const given = new Map<string, unknown>(Object.entries(inputs));
  const answers: [string, ToolInputAnswer][] = [];
  const invalid: string[] = [];
  for (const { tool_call_id, request } of payload.requests) {
    const answer = readToolInputAnswer(request, given.get(tool_call_id));
    given.delete(tool_call_id);
    if (answer) answers.push([tool_call_id, answer]);
    else invalid.push(tool_call_id);
  }
  if (invalid.length > 0) {
    return { status: 400, error: 'Every waiting tool call needs a valid answer', invalid };
  }
  if (given.size > 0) return { status: 400, error: 'Answers contain an unknown tool call' };
  return {
    resumeValue: { type: 'tool_input', id: payload.id, answers: Object.fromEntries(answers) },
  };
}

/** An answered question, kept on the job so that any server can restore its record. */
export interface ResolvedToolInput {
  toolCallId: string;
  input: Agents.ToolInputRecord;
}

/** What was asked and answered in a pause, for each of its calls. */
export function readAnsweredInputs(
  action: Agents.PendingAction | undefined,
  answers: ToolInputResumeValue['answers'] | undefined,
): ResolvedToolInput[] {
  if (action?.payload.type !== 'tool_input') return [];
  const { actionId } = action;
  return action.payload.requests.flatMap(({ tool_call_id: toolCallId, request: form }) => {
    const answer =
      answers != null && Object.prototype.hasOwnProperty.call(answers, toolCallId)
        ? answers[toolCallId]
        : undefined;
    return answer ? [{ toolCallId, input: { actionId, form, answer } }] : [];
  });
}

/** Adds an accepted answer to the job's records. One call may ask several times. */
export function appendResolvedToolInputs(
  retained: readonly ResolvedToolInput[] | undefined,
  action: Agents.PendingAction | undefined,
  answers: ToolInputResumeValue['answers'] | undefined,
): ResolvedToolInput[] | undefined {
  const records = [...(retained ?? [])];
  const known = new Set(
    records.filter(({ input }) => input.actionId === action?.actionId).map((r) => r.toolCallId),
  );
  records.push(...readAnsweredInputs(action, answers).filter((r) => !known.has(r.toolCallId)));
  return records.length > 0 ? records : undefined;
}

/** Reads the records stored on a job. A malformed value must not stop the run from loading. */
export function parseResolvedToolInputs(raw: string | undefined): ResolvedToolInput[] | undefined {
  if (!raw) return undefined;
  try {
    const records: ResolvedToolInput[] = JSON.parse(raw);
    const valid =
      Array.isArray(records) &&
      records.every(
        (item) =>
          typeof item?.toolCallId === 'string' &&
          typeof item.input?.actionId === 'string' &&
          Array.isArray(item.input.form?.questions) &&
          item.input.answer?.replies != null,
      );
    return valid && records.length > 0 ? records : undefined;
  } catch {
    return undefined;
  }
}

/** What a job knows about the questions of its tools. */
export interface ToolInputJob {
  resolvedToolInputs?: readonly ResolvedToolInput[];
}

interface AskedPart {
  type?: string;
  tool_call?: {
    id?: unknown;
    name?: unknown;
    inputs?: Agents.ToolInputRecord[];
    subagent_content?: unknown;
  };
}

/** Puts answered questions on the calls that asked them, also on those of subagents. Pure. */
export function attachInputRecords<TPart extends AskedPart>(
  content: TPart[],
  inputs: ReadonlyMap<unknown, Agents.ToolInputRecord[]> = new Map(),
): TPart[] {
  if (inputs.size === 0) return content;
  const attach = <T extends TPart>(parts: T[]): T[] => {
    let changed = false;
    const next = parts.map((part) => {
      const call = part?.tool_call;
      if (part?.type !== 'tool_call' || call?.name == null) return part;
      const below = call.subagent_content;
      const nested = Array.isArray(below) ? attach(below) : below;
      const found = inputs.get(call.id);
      if (!found && nested === below) return part;
      changed = true;
      const known = new Set(found?.map(({ actionId }) => actionId));
      const earlier = (call.inputs ?? []).filter(({ actionId }) => !known.has(actionId));
      return {
        ...part,
        tool_call: {
          ...call,
          ...(found && { inputs: [...earlier, ...found] }),
          ...(nested !== below && { subagent_content: nested }),
        },
      };
    });
    return changed ? next : parts;
  };
  return attach(content);
}

/**
 * Puts the answered questions of a run on its content, which is built from events without them.
 * One that still waits is not among them: the pending action shows it while it can be answered. Pure.
 */
export function attachToolInputs<TPart extends AskedPart>(
  content: TPart[],
  job: ToolInputJob | null | undefined,
): TPart[] {
  const inputs = new Map<string, Agents.ToolInputRecord[]>();
  for (const { toolCallId, input } of job?.resolvedToolInputs ?? []) {
    inputs.set(toolCallId, [...(inputs.get(toolCallId) ?? []), input]);
  }
  return attachInputRecords(content, inputs);
}

/** The same for content that is about to be saved and is held by others, so it is changed in place. */
export function stampToolInputs(
  content: TMessageContentParts[],
  job: ToolInputJob | null | undefined,
): void {
  const next = attachToolInputs(content, job);
  if (next !== content) content.splice(0, content.length, ...next);
}

/** Every text of submitted answers, for checks that run before the answers are validated. */
export function getToolInputTexts(inputs: unknown): string[] {
  const texts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (typeof value === 'string') {
      if (value.length > 0) texts.push(value);
    } else if (value != null && typeof value === 'object' && depth < MAX_ANSWER_DEPTH) {
      for (const item of Object.values(value)) visit(item, depth + 1);
    }
  };
  visit(inputs, 0);
  return texts.length > 1 ? [...texts, texts.join('\n')] : texts;
}

/** The same texts for the content rules, which read them as a message and as an answer. */
export function getToolInputFragments(inputs: unknown): TextContentFragment[] {
  const texts = getToolInputTexts(inputs);
  return [
    ...extractMessageContent(texts.map((content) => ({ role: 'user', content }))),
    ...texts.flatMap((answer) => extractChatContent({ answer })),
  ];
}
