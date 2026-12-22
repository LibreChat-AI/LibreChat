import { ContentTypes, StepEvents, StepTypes } from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';

export type StepEvent = { event: string; data?: unknown };

/** The arguments of unfinished calls as far as they are written, by tool call id. */
export type WrittenArgs = ReadonlyMap<string, string>;

type OpenCall = { id?: string; index?: number; text: string };

/** A delta that streams tool calls; OAuth, action and approval prompts are emitted unfolded. */
function readToolCallDelta({ event, data }: StepEvent): Agents.RunStepDeltaEvent | undefined {
  if (event !== StepEvents.ON_RUN_STEP_DELTA) {
    return undefined;
  }
  const step = data as Agents.RunStepDeltaEvent | undefined;
  return step?.delta?.auth == null && step?.delta?.approval == null ? step : undefined;
}

/** Whether an event adds to the arguments of a call. */
export const writesArgs = (event: StepEvent): boolean =>
  readToolCallDelta(event)?.delta?.tool_calls?.some(({ args }) => !!args) === true;

/** Later chunks of a call carry at most its index, so they belong to the step's latest call. */
function findCall(
  calls: readonly OpenCall[],
  { id, index }: Agents.ToolCallChunk,
): OpenCall | undefined {
  return (
    calls.find((call) => id && call.id === id) ??
    calls.find((call) => index != null && call.index === index && !(id && call.id)) ??
    (id ? undefined : calls[calls.length - 1])
  );
}

/**
 * Follows the arguments of a run's unfinished calls through the events it emits.
 *
 * The run's content is what gets saved and sent back to the model, so the SDK keeps a call's
 * later, nameless chunks out of it until the call completes. Readers who join before that need
 * them, so they are kept here and added only to the snapshot such a reader is sent.
 */
export class CallArgs {
  private readonly steps = new Map<string, OpenCall[]>();

  observe({ event, data }: StepEvent): void {
    if (event === StepEvents.ON_RUN_STEP_DELTA) {
      this.append(readToolCallDelta({ event, data }));
    } else if (event === StepEvents.ON_RUN_STEP) {
      this.open(data as Agents.RunStep | undefined);
    } else if (event === StepEvents.ON_RUN_STEP_COMPLETED) {
      this.settle((data as { result?: Agents.ToolEndEvent } | undefined)?.result);
    }
  }

  get written(): WrittenArgs {
    const written = new Map<string, string>();
    for (const calls of this.steps.values()) {
      for (const { id, text } of calls) {
        if (id && text) {
          written.set(id, text);
        }
      }
    }
    return written;
  }

  private open(step: Agents.RunStep | undefined): void {
    if (step?.stepDetails?.type !== StepTypes.TOOL_CALLS) {
      return;
    }
    const calls = this.steps.get(step.id) ?? [];
    for (const call of step.stepDetails.tool_calls ?? []) {
      if (call.id && !calls.some(({ id }) => id === call.id)) {
        const args = 'args' in call ? call.args : undefined;
        calls.push({ id: call.id, text: typeof args === 'string' ? args : '' });
      }
    }
    this.steps.set(step.id, calls);
  }

  private append(step: Agents.RunStepDeltaEvent | undefined): void {
    const calls = step && this.steps.get(step.id);
    if (calls == null) {
      return;
    }
    for (const chunk of step?.delta?.tool_calls ?? []) {
      let call = findCall(calls, chunk);
      if (call == null) {
        call = { text: '' };
        calls.push(call);
      }
      call.id ||= chunk.id;
      call.index ??= chunk.index;
      call.text += chunk.args ?? '';
    }
  }

  private settle(result: Agents.ToolEndEvent | undefined): void {
    const calls = result && this.steps.get(result.id);
    if (result == null || calls == null) {
      return;
    }
    const open = calls.filter(({ id }) => id !== result.tool_call?.id);
    if (open.length > 0) {
      this.steps.set(result.id, open);
    } else {
      this.steps.delete(result.id);
    }
  }
}

const isJSON = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whole arguments stay as the run holds them, since it may have filled them in itself.
 * An empty object only announces the call.
 */
const isUnfinished = (args: unknown): boolean =>
  typeof args === 'string'
    ? !isJSON(args)
    : args == null || (typeof args === 'object' && Object.keys(args).length === 0);

/** A reader's copy of the content, in which unfinished calls show their arguments so far. */
export function withWrittenArgs(
  content: Agents.MessageContentComplex[],
  written: WrittenArgs,
): Agents.MessageContentComplex[] {
  if (written.size === 0) {
    return content;
  }
  return content.map((part) => {
    const call = part?.type === ContentTypes.TOOL_CALL ? part.tool_call : undefined;
    const args = call?.progress === 1 || call?.output != null ? undefined : written.get(call?.id);
    return args != null && isUnfinished(call.args)
      ? { ...part, tool_call: { ...call, args } }
      : part;
  });
}
