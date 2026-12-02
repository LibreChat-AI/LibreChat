import type { SummaryContentPart, TMessageContentParts } from './types/content';
import { ContentTypes } from './types/runs';

/** Text of a summary content part, in any persisted shape, `content` blocks
 *  today, a string `content` or a bare `text` on rows written before them.
 *  Empty for anything else. */
export function getSummaryPartText(part: TMessageContentParts | null | undefined): string {
  if (part?.type !== ContentTypes.SUMMARY) {
    return '';
  }
  /** Widened on purpose: rows written before summary `content` blocks hold a
   *  string `content` or a bare `text`, neither of which the part type models. */
  const content: unknown = part.content;
  if (typeof content === 'string') {
    return content.trim();
  }
  if (Array.isArray(content)) {
    let text = '';
    for (const block of content) {
      if (block != null && typeof block === 'object' && 'text' in block) {
        text += typeof block.text === 'string' ? block.text : '';
      }
    }
    return text.trim();
  }
  return 'text' in part && typeof part.text === 'string' ? part.text.trim() : '';
}

/**
 * A summary that can stand for the history it covers: it carries text, and its
 * round both finished and did not error. A round that failed or was cut off
 * keeps whatever deltas it streamed, so its text is a truncated prefix of the
 * history it was summarizing rather than a checkpoint for it, the same test
 * `isCompactedLeaf` applies when deciding whether a compaction can be retried.
 *
 * `failed` has only been stamped since the server began recording errored
 * rounds, so the flags alone cannot vouch for older rows. The aggregator gives
 * the structural answer: deltas stream `content` blocks into the part, and only
 * a completed round replaces it with the final block, which is the only writer
 * of `boundary`. A `content`-block summary without one therefore never
 * finished, however it was stored. Rows in the bare-`text` shape predate that
 * aggregator and are left to the flags.
 */
export function isUsableSummaryPart(part: unknown): part is SummaryContentPart {
  if (part == null || typeof part !== 'object' || !('type' in part)) {
    return false;
  }
  if (part.type !== ContentTypes.SUMMARY) {
    return false;
  }
  /** Narrowed by the discriminant above: this is the summary union member. */
  const summary = part as SummaryContentPart;
  if (summary.failed === true || summary.summarizing === true) {
    return false;
  }
  if (Array.isArray(summary.content) && summary.boundary == null) {
    return false;
  }
  return getSummaryPartText(summary).length > 0;
}

/**
 * The summary a message offers as the conversation's checkpoint: the last
 * usable one in its content (last-summary-wins). Null when the message carries
 * none, an empty or failed summary leaves the history it hangs off in place.
 */
export function findCheckpointSummaryPart(content: unknown): SummaryContentPart | null {
  if (!Array.isArray(content)) {
    return null;
  }
  let checkpoint: SummaryContentPart | null = null;
  for (const part of content) {
    if (isUsableSummaryPart(part)) {
      checkpoint = part;
    }
  }
  return checkpoint;
}

type HistoryNode = {
  messageId: string;
  parentMessageId?: string | null;
  summary?: string | null;
  hasCheckpointSummary?: boolean;
  content?: unknown;
};

/** A persisted checkpoint includes its own turn and all its ancestors. */
export function coveredByCompaction(rows: readonly HistoryNode[]): Set<string> {
  let parents: Map<string, string | null | undefined> | undefined;
  const covered = new Set<string>();
  for (const row of rows) {
    if (!row.hasCheckpointSummary && !row.summary && !findCheckpointSummaryPart(row.content))
      continue;
    parents ??= new Map(rows.map((item) => [item.messageId, item.parentMessageId]));
    let id: string | null | undefined = row.messageId;
    while (id && parents.has(id) && !covered.has(id)) {
      covered.add(id);
      id = parents.get(id);
    }
  }
  return covered;
}
