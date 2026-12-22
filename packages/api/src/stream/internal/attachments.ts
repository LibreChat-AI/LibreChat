import { isDeepStrictEqual } from 'node:util';
import { Tools } from 'librechat-data-provider';
import type { ChunkEmission } from './chunkPublication';
import type { StreamEvent } from '~/types/events';
import { parseChunkEmission, readChunkEmission, stampChunkEmission } from './chunkPublication';

export type AttachmentEvent = Omit<StreamEvent, 'data'> & { data: Record<string, unknown> };

interface Entry {
  event: AttachmentEvent;
  /** What a later event must share to replace or repeat this one; undefined never matches. */
  key?: string;
  /** The last emission the entry holds. */
  emission?: string;
}

export function isAttachmentEvent(event: object): event is AttachmentEvent {
  return (
    'event' in event &&
    event.event === 'attachment' &&
    'data' in event &&
    event.data != null &&
    typeof event.data === 'object'
  );
}

/** The attachment a durable log entry holds, stamped when the build that wrote it stamps them. */
export function readLoggedAttachment(chunk: object): AttachmentEvent | undefined {
  if (!isAttachmentEvent(chunk)) {
    return undefined;
  }
  const event: AttachmentEvent = { event: chunk.event, data: chunk.data };
  const emission = 'emission' in chunk ? parseChunkEmission(chunk.emission) : undefined;
  if (emission != null) {
    stampChunkEmission(event, emission);
  }
  return event;
}

const emissionKey = ([emitter, ordinal]: ChunkEmission): string => `${emitter}:${ordinal}`;

function searchTurn(search: unknown): unknown {
  return search != null && typeof search === 'object' && 'turn' in search ? search.turn : undefined;
}

function attachmentKey({ data }: AttachmentEvent): string | undefined {
  const file = data.file_id ?? data.filepath;
  if (file == null && data.toolCallId == null) {
    return undefined;
  }
  return JSON.stringify([
    file == null ? data.type : 'file',
    file,
    data.toolCallId,
    data.agentId,
    data.stepId,
    searchTurn(data[Tools.web_search]),
  ]);
}

/**
 * The attachments a run has sent, for a reader who joins after they went out. They are not part
 * of the message content, so no content snapshot holds them.
 *
 * A file sent again with its resolved preview, and a search sent again as its sources are read,
 * replace what they update, so a reader gets each attachment once and in its latest state.
 */
export class AttachmentReplay {
  private entries: Entry[] = [];
  private emissions = new Set<string>();
  /**
   * What the log holds without a stamp, each state on its own. An older build stamps only the
   * live copy of an attachment, so the two can be told to be one event only by their data.
   */
  private unstamped: AttachmentEvent['data'][] = [];

  constructor(logged: readonly StreamEvent[] = []) {
    for (const event of logged) {
      if (!isAttachmentEvent(event)) {
        continue;
      }
      this.add(event);
      if (readChunkEmission(event) == null) {
        this.unstamped.push(event.data);
      }
    }
  }

  get events(): AttachmentEvent[] {
    return this.entries.map(({ event }) => event);
  }

  add(event: AttachmentEvent): void {
    const stamp = readChunkEmission(event);
    const emission = stamp == null ? undefined : emissionKey(stamp);
    if (emission != null) {
      this.emissions.add(emission);
    }
    this.put({ event, key: attachmentKey(event), emission });
  }

  /** Whether a live event is one of these, or an earlier state of one. */
  covers(event: object): boolean {
    const emission = readChunkEmission(event);
    if (emission != null && this.emissions.has(emissionKey(emission))) {
      return true;
    }
    return (
      this.unstamped.length > 0 &&
      isAttachmentEvent(event) &&
      this.unstamped.some((data) => isDeepStrictEqual(data, event.data))
    );
  }

  copy(): AttachmentReplay {
    const copy = new AttachmentReplay();
    copy.entries = [...this.entries];
    copy.emissions = new Set(this.emissions);
    copy.unstamped = [...this.unstamped];
    return copy;
  }

  /** Puts what the run's log holds first, then what this replica sent after the log was read. */
  restore(logged: readonly StreamEvent[]): void {
    const local = this.entries;
    const emissions = this.emissions;
    const log = new AttachmentReplay(logged);
    this.entries = log.entries;
    this.emissions = log.emissions;
    this.unstamped = log.unstamped;
    for (const entry of local) {
      if (entry.emission == null || !this.emissions.has(entry.emission)) {
        this.put(entry);
      }
    }
    for (const emission of emissions) {
      this.emissions.add(emission);
    }
  }

  private put(entry: Entry): void {
    const { key, event } = entry;
    const matches = (candidate: Entry): boolean => key != null && candidate.key === key;
    const { data } = event;
    if (data.file_id == null && data.filepath == null && data.type !== Tools.web_search) {
      /** One tool call may send several of these, so only an identical one is a repeat. */
      const repeated = this.entries.some(
        (candidate) => matches(candidate) && isDeepStrictEqual(candidate.event.data, data),
      );
      if (!repeated) {
        this.entries.push(entry);
      }
      return;
    }
    const index = this.entries.findIndex(matches);
    if (index < 0) {
      this.entries.push(entry);
      return;
    }
    this.entries[index] =
      data.type === Tools.web_search
        ? entry
        : {
            ...entry,
            event: { event: event.event, data: { ...this.entries[index].event.data, ...data } },
          };
  }
}
