import { randomUUID } from 'node:crypto';
import { StepEvents } from 'librechat-data-provider';
import type { ArtifactAnswer, LeanArtifactReport } from '@librechat/data-schemas';
import type { ArtifactVersionEvent } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

/**
 * Milliseconds after the question at which to look for the report. A page reports half a second
 * after it has loaded and at the latest after 2.2 s. A longer wait looks on once a second.
 */
const LOOKS = [400, 900, 1_500, 2_200, 3_000];
const LOOK_INTERVAL_MS = 1_000;
/** Kept free for the last look, so that the wait ends in time. */
const LOOK_MS = 100;

/** Why nothing is known about the display of a version. */
export type PendingReason =
  /** No client is connected to the run. */
  | 'no_viewer'
  /** The person's client does not display this version. */
  | 'not_open'
  | 'no_answer'
  /** The run was stopped while it waited. */
  | 'stopped';

/** The way from a run to the client of its person. One for each batch of tool calls. */
export interface ArtifactChannel {
  isWatched: () => Promise<boolean>;
  announce: (event: ArtifactVersionEvent) => Promise<void>;
  /** When the calls of the batch stop waiting. The first that waits sets it for all of them. */
  until?: number;
}

/** How a client is asked, as it is sent on the stream. */
export interface VersionMessage {
  event: StepEvents.ON_ARTIFACT_VERSION;
  data: ArtifactVersionEvent;
}

/** What the channel needs of the manager of chat streams. */
interface RunStreams {
  hasActiveSubscriber: (streamId: string, createdAt: number) => Promise<boolean>;
  emitChunk: (
    streamId: string,
    event: VersionMessage,
    options: { expectedCreatedAt: number },
  ) => Promise<void>;
}

/** Only for a run with a chat stream. Asks nobody until an artifact has been saved. */
export function createArtifactChannel({
  streamId,
  jobCreatedAt,
  streams,
}: {
  streamId?: string | null;
  jobCreatedAt?: number;
  streams: RunStreams;
}): ArtifactChannel | undefined {
  if (!streamId || jobCreatedAt === undefined) {
    return undefined;
  }
  let watched: Promise<boolean> | undefined;
  return {
    isWatched: () => (watched ??= streams.hasActiveSubscriber(streamId, jobCreatedAt)),
    announce: (data) =>
      streams.emitChunk(
        streamId,
        { event: StepEvents.ON_ARTIFACT_VERSION, data },
        { expectedCreatedAt: jobCreatedAt },
      ),
  };
}

/** Waits for the work, but no longer than until `until` or until the run is stopped. */
async function within<T>(
  work: Promise<T>,
  until: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  let end = () => {};
  const over = new Promise<undefined>((resolve) => {
    end = () => resolve(undefined);
  });
  const timer = setTimeout(end, Math.max(0, until - Date.now()));
  signal?.addEventListener('abort', end, { once: true });
  if (signal?.aborted) {
    end();
  }
  try {
    return await Promise.race([work, over]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', end);
  }
}

const NEVER = new Promise<never>(() => {});

interface DisplayQuestion {
  artifact: Omit<ArtifactVersionEvent, 'ask'>;
  channel?: ArtifactChannel;
  /** Milliseconds to wait at most. */
  wait: number;
  signal?: AbortSignal;
  /** Whether the version is not new, so that there may be a report already. */
  isKnown?: boolean;
  find: (ask: string) => Promise<ArtifactAnswer>;
  logger: { error: (...args: unknown[]) => void };
}

/**
 * Asks the person's client to display a version that has been saved, and waits a moment for what
 * it finds out. The client reports to any server, so the answer is read from the database. The
 * version is saved whatever happens here, so nothing in here fails the call.
 */
export async function awaitDisplay({
  artifact,
  channel,
  wait,
  signal,
  isKnown = false,
  find,
  logger,
}: DisplayQuestion): Promise<LeanArtifactReport | PendingReason> {
  const ask = randomUUID();
  const failed = (error: unknown) =>
    logger.error('[exhibit] Asking for the display failed', getSafeErrorMetadata(error));
  const look = () =>
    find(ask).catch((error: unknown) => {
      failed(error);
      return undefined;
    });

  const started = Date.now();
  const longest = started + wait;
  if (isKnown) {
    const known = await within(look(), longest, signal);
    if (known?.report) {
      return known.report;
    }
  }
  if (!channel) {
    return 'no_viewer';
  }
  const until = (channel.until ??= longest);
  if (until <= Date.now()) {
    return 'no_answer';
  }
  const isWatched = channel.isWatched().catch((error: unknown) => {
    failed(error);
    return false;
  });
  if (!(await within(isWatched, until, signal))) {
    return signal?.aborted ? 'stopped' : 'no_viewer';
  }
  void channel.announce({ ...artifact, ask }).catch(failed);

  let isDeclined = false;
  const asked = Date.now();
  for (let turn = 0; ; turn++) {
    const last = LOOKS[LOOKS.length - 1];
    const after = LOOKS[turn] ?? last + (turn - LOOKS.length + 1) * LOOK_INTERVAL_MS;
    const at = Math.min(asked + after, until - LOOK_MS);
    await within(NEVER, at, signal);
    if (signal?.aborted) {
      return 'stopped';
    }
    const answer = await within(look(), until, signal);
    if (answer?.report) {
      return answer.report;
    }
    /** Another tab may display it, whose report takes longer than a no. So there is one more look. */
    if (isDeclined) {
      return 'not_open';
    }
    isDeclined = answer?.declined === true;
    if (at >= until - LOOK_MS || Date.now() >= until) {
      return isDeclined ? 'not_open' : 'no_answer';
    }
  }
}
