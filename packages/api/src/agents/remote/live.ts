import { logger } from '@librechat/data-schemas';
import { StepEvents, StepTypes, liveAnswerConfigSchema } from 'librechat-data-provider';
import type { SubagentContentFrame, TLiveAnswerConfig, Agents } from 'librechat-data-provider';
import type { GenerationJobManagerClass } from '~/stream';
import { createSubagentContentFold } from '../subagentContent';
import { omitReasoningReplayFromDelta } from '~/utils/message';
import { mergeDeltaFrames } from '../subagentGeneration';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withTimeout } from '~/utils/promise';

/** What a kept event costs beside its text, in characters. */
const EVENT_CHARS = 200;
/** Pieces are joined up to this many characters. Joined strings hold on to their pieces, which take
 *  many times their text, so a joined event of this size is copied, which leaves only its text. */
const JOINED_CHARS = 4_096;

type LiveFrame = Extract<
  SubagentContentFrame,
  {
    event:
      | StepEvents.ON_RUN_STEP
      | StepEvents.ON_RUN_STEP_DELTA
      | StepEvents.ON_RUN_STEP_COMPLETED
      | StepEvents.ON_RUN_STEP_CLOSED
      | StepEvents.ON_MESSAGE_DELTA
      | StepEvents.ON_REASONING_DELTA;
  }
>;

/** Which agent of a run an event comes from. */
export interface LiveSource {
  last_agent_id?: string;
  langgraph_node?: string;
  hide_sequential_outputs?: boolean;
}

/** An answer as its stream has it. */
export interface LiveBefore {
  /** At the positions that the run numbers its parts by, so some may be empty. */
  content: Agents.MessageContentComplex[];
  steps: Agents.RunStep[];
}

export type LiveAnswerManager = Pick<
  GenerationJobManagerClass,
  'emitChunk' | 'setContentParts' | 'releaseContentParts' | 'flushCoalescedStreamBuffers'
>;

/**
 * The answer of a run for a person who has its chat open. It observes the run: nothing here throws,
 * and the run never waits for it. The events stay in this process until a page follows the run, so
 * a run that nobody follows writes nothing.
 */
export interface LiveAnswer {
  /** Keeps events from now on. For a run that writes into a chat, before its model answers. */
  open(): void;
  /** Sets how much is kept. Without it the defaults hold. */
  limit(limits?: Partial<TLiveAnswerConfig>): void;
  write(event: string, data: unknown, source?: LiveSource): void;
  /** A page follows the run: writes what is kept, then every event as it comes. */
  release(): void;
  /** Goes on after what the run wrote into its stream before a pause. Call before `release`. */
  seed(before: LiveBefore): void;
  /** For a pause: writes what is kept, also where no page follows, as the run that goes on may be in
   *  another process. Resolves once it is written, or given up. */
  flush(): Promise<void>;
  /** Nothing more is written. What is still kept is dropped: the stored answer replaces it. */
  close(): void;
}

/** What the runs of one manager keep together, in characters. */
const totals = new WeakMap<LiveAnswerManager, { chars: number }>();

function readTotal(manager: LiveAnswerManager): { chars: number } {
  const known = totals.get(manager);
  if (known) return known;
  const total = { chars: 0 };
  totals.set(manager, total);
  return total;
}

/** The web chat's rule: agents before the last one may hide their text, never their tool calls. */
function isHidden(frame: LiveFrame, source?: LiveSource): boolean {
  if (!source?.hide_sequential_outputs) return false;
  const { last_agent_id: last, langgraph_node: node } = source;
  if (last && node?.endsWith(last)) return false;
  if (frame.event === StepEvents.ON_RUN_STEP)
    return frame.data.stepDetails.type !== StepTypes.TOOL_CALLS;
  return (
    frame.event === StepEvents.ON_MESSAGE_DELTA || frame.event === StepEvents.ON_REASONING_DELTA
  );
}

function deltaChars(content: Agents.MessageDelta['content'] | undefined): number {
  let chars = 0;
  for (const part of content ?? []) {
    if ('text' in part && typeof part.text === 'string') chars += part.text.length;
    if ('think' in part && typeof part.think === 'string') chars += part.think.length;
  }
  return chars;
}

const copy = ({ event, data }: LiveFrame, json = JSON.stringify(data)): LiveFrame =>
  ({ event, data: JSON.parse(json) }) as LiveFrame;

/** The event as this module keeps it, with its size. Steps are copied, as the run changes them. */
function keep(frame: LiveFrame): { frame: LiveFrame; chars: number } {
  if (frame.event === StepEvents.ON_MESSAGE_DELTA)
    return { frame, chars: deltaChars(frame.data.delta.content) };
  if (frame.event === StepEvents.ON_REASONING_DELTA)
    return {
      frame: { event: frame.event, data: omitReasoningReplayFromDelta(frame.data) },
      chars: deltaChars(frame.data.delta.content),
    };
  const json = JSON.stringify(frame.data);
  return { frame: copy(frame, json), chars: json.length };
}

/** The arguments of one call arrive in many pieces, which a reader joins the same way. */
function mergeArguments(previous: LiveFrame, next: LiveFrame): LiveFrame | null {
  if (
    previous.event !== StepEvents.ON_RUN_STEP_DELTA ||
    next.event !== StepEvents.ON_RUN_STEP_DELTA ||
    previous.data.id !== next.data.id
  )
    return null;
  const [left, ...others] = previous.data.delta.tool_calls ?? [];
  const [right, ...more] = next.data.delta.tool_calls ?? [];
  if (!left || !right || others.length > 0 || more.length > 0) return null;
  const { args, index, type: _type, ...rest } = right;
  if (typeof left.args !== 'string' || typeof args !== 'string' || left.index !== index)
    return null;
  if (Object.values(rest).some((value) => value != null && value !== '')) return null;
  return {
    event: previous.event,
    data: {
      ...previous.data,
      delta: { ...previous.data.delta, tool_calls: [{ ...left, args: left.args + args }] },
    },
  };
}

export function createLiveAnswer({
  manager,
  runId,
  createdAt,
}: {
  manager: LiveAnswerManager;
  runId: string;
  createdAt: number;
}): LiveAnswer {
  const total = readTotal(manager);
  const queue: { frame: LiveFrame; chars: number }[] = [];
  let limits = liveAnswerConfigSchema.parse({});
  let state: 'idle' | 'keeping' | 'writing' | 'closed' = 'idle';
  let fold: ReturnType<typeof createSubagentContentFold> | undefined;
  let isSeeded = false;
  let chars = 0;
  let busy = false;
  let pumping = Promise.resolve();

  const count = (added: number): void => {
    chars += added;
    total.chars += added;
  };
  const close = (): void => {
    state = 'closed';
    queue.length = 0;
    count(-chars);
  };
  const giveUp = (reason: string, error?: unknown): void => {
    close();
    logger.warn(`[LiveAnswer] ${reason}; an open chat shows the answer once it is stored`, {
      runId,
      ...(error != null && getSafeErrorMetadata(error)),
    });
  };
  /** The call a run paused at is the last thing before the pause, so without it a part is missing. */
  const isUnknown = ({ event, data }: LiveFrame): boolean =>
    isSeeded &&
    event === StepEvents.ON_RUN_STEP_COMPLETED &&
    !fold?.aggregator.stepMap.has(data.result?.id ?? '');
  const drain = async (): Promise<void> => {
    busy = true;
    try {
      for (let entry = queue.shift(); entry && state === 'writing'; entry = queue.shift()) {
        count(-entry.chars);
        if (isUnknown(entry.frame)) {
          giveUp('The answer before the pause is not complete');
          return;
        }
        /** One synchronous step: a page that joins between the two would get the event twice. */
        fold?.apply(entry.frame);
        await manager.emitChunk(
          runId,
          { event: entry.frame.event, data: { ...entry.frame.data } },
          { expectedCreatedAt: createdAt, optional: true },
        );
      }
    } catch (error) {
      if (state !== 'closed') giveUp('The answer could not be shown while it is written', error);
    } finally {
      busy = false;
    }
  };
  const pump = (): void => {
    if (!busy) pumping = drain();
  };
  const release = (): void => {
    if (state !== 'keeping') return;
    state = 'writing';
    try {
      fold ??= createSubagentContentFold();
      manager.setContentParts(
        runId,
        fold.aggregator.contentParts as Agents.MessageContentComplex[],
        createdAt,
      );
    } catch (error) {
      giveUp('The answer could not be shown while it is written', error);
      return;
    }
    pump();
  };
  return {
    open() {
      if (state === 'idle' && limits.maxRunChars > 0) state = 'keeping';
    },
    limit(configured) {
      limits = liveAnswerConfigSchema.parse(configured ?? {});
    },
    write(event, data, source) {
      if (state === 'idle' || state === 'closed' || data == null) return;
      try {
        /** The SDK's event names and payloads have the values of the wire types. */
        const frame = { event, data } as LiveFrame;
        if (isHidden(frame, source)) return;
        const next = keep(frame);
        const last = queue[queue.length - 1];
        const merged =
          last &&
          last.chars < JOINED_CHARS &&
          (mergeDeltaFrames(last.frame, next.frame) ?? mergeArguments(last.frame, next.frame));
        const added = merged ? next.chars : next.chars + EVENT_CHARS;
        if (chars + added > limits.maxRunChars || total.chars + added > limits.maxTotalChars) {
          giveUp('The answer is too long to be kept');
          return;
        }
        count(added);
        const entry = {
          frame: merged ? (merged as LiveFrame) : next.frame,
          chars: merged ? last.chars + added : added,
        };
        if (merged && entry.chars >= JOINED_CHARS) entry.frame = copy(entry.frame);
        if (merged) queue[queue.length - 1] = entry;
        else queue.push(entry);
        if (state === 'writing') pump();
      } catch (error) {
        giveUp('An event of the answer could not be kept', error);
      }
    },
    release,
    seed({ content, steps }) {
      if (state !== 'keeping') return;
      isSeeded = true;
      fold = createSubagentContentFold();
      const { contentParts } = fold.aggregator;
      /** Copied, as the run before the pause may be in this process and its parts are not ours. */
      for (const data of structuredClone(steps))
        fold.apply({ event: StepEvents.ON_RUN_STEP, data });
      content.forEach((part, index) => {
        contentParts[index] = structuredClone(part) as (typeof contentParts)[number];
      });
    },
    async flush() {
      release();
      try {
        // A trailing delta can still be in the Redis batch after emitChunk resolves.
        const written = fold
          ? pumping.then(() => manager.flushCoalescedStreamBuffers(runId))
          : pumping;
        await withTimeout(written, limits.pauseWriteMs, 'The answer was not written in time');
      } catch (error) {
        giveUp('The answer could not be written before the pause', error);
      }
      if (fold) manager.releaseContentParts(runId, createdAt);
    },
    close,
  };
}
