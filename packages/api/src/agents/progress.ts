import { StepEvents } from 'librechat-data-provider';
import type { ToolProgressEvent } from 'librechat-data-provider';

/** What a running tool says about how far it is. */
export type ToolProgress = Pick<ToolProgressEvent, 'progress' | 'total' | 'message'>;

export type ToolProgressEmitter = (event: ToolProgressEvent) => void;

/**
 * Not settings: a person cannot read faster, and each report is kept with the run for those who
 * open it later, so a server may not send as many as it likes.
 */
const PAUSE_MS = 1000;
const MAX_MESSAGE = 300;
/** Longer than this it says nothing about progress, and the filters would have to read all of it. */
const MAX_READ = 10_000;

/**
 * Control characters, line breaks, and characters that embed, override or isolate a direction.
 * Others that cannot be seen stay: emoji and some scripts need them.
 */
const UNSEEN = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\s]+/gu;
/** Half of a character that was cut in two. */
const CUT = /[\uD800-\uDBFF]$/;

/**
 * One line of plain text. The server wrote it, so nothing in it is trusted. The filters read it
 * whole, as it came and as one line: they would not know a secret that was cut in two.
 */
function toLine(message: string | undefined, mayShow: (message: string) => boolean): string {
  if (!message || message.length > MAX_READ) return '';
  const line = message.replace(UNSEEN, ' ').trim();
  if (!line || !mayShow(message) || (line !== message && !mayShow(line))) return '';
  return line.length > MAX_MESSAGE ? `${line.slice(0, MAX_MESSAGE).replace(CUT, '')}…` : line;
}

export interface ToolProgressReporter {
  report: (progress: ToolProgress) => void;
  /** Drops what was not sent yet: the result of the tool is there, or it failed. */
  stop: () => void;
}

/**
 * Passes on what one tool call reports, at most once a second and always the latest. It never
 * throws, because the call must not fail for a report.
 */
export function createToolProgressReporter({
  toolCallId,
  runId,
  mayShow,
  emit,
}: {
  toolCallId: string;
  runId?: string;
  /** Whether the filters for tool output let the text through. The numbers go out either way. */
  mayShow: (message: string) => boolean;
  emit: ToolProgressEmitter;
}): ToolProgressReporter {
  let latest: ToolProgress | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const send = (): void => {
    timer = undefined;
    if (!latest || stopped) return;
    const { progress, total, message } = latest;
    latest = undefined;
    timer = setTimeout(send, PAUSE_MS);
    timer.unref();
    try {
      const line = toLine(message, mayShow);
      emit({
        tool_call_id: toolCallId,
        ...(runId != null && { runId }),
        progress,
        ...(total != null && { total }),
        ...(line && { message: line }),
      });
    } catch {
      /** The stream is gone. The call goes on. */
    }
  };

  return {
    report: (progress) => {
      latest = progress;
      if (timer === undefined) send();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

interface RunStreams {
  emitChunk: (
    streamId: string,
    event: { event: string; data: ToolProgressEvent },
    options: { expectedCreatedAt?: number },
  ) => Promise<unknown>;
}

/** Sends reports to whoever watches the run. A report that cannot be sent is dropped. */
export function createToolProgressEmitter({
  streamId,
  jobCreatedAt,
  streams,
}: {
  streamId?: string | null;
  jobCreatedAt?: number;
  streams: RunStreams;
}): ToolProgressEmitter | undefined {
  if (!streamId) return undefined;
  return (data) => {
    streams
      .emitChunk(
        streamId,
        { event: StepEvents.ON_TOOL_PROGRESS, data },
        { expectedCreatedAt: jobCreatedAt },
      )
      .catch(() => undefined);
  };
}
