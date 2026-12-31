import {
  Constants,
  ContentTypes,
  A2A_STEP_TOOL,
  isOpaqueReasoning,
  readableReasoning,
  resolveDisplayToolCall,
} from 'librechat-data-provider';
import type { Agents, TAttachment, PartMetadata, StoredContentPart } from 'librechat-data-provider';
import type { TOptions } from 'i18next';
import type { FindToolLabel, ToolFriendlyNameKey } from '../../../core/parts/toolLabels';
import type { SpanOutcome, SpanSummary } from '../../../core/parts/outcome';
import type { ArtifactLineKey } from '../../../core/parts/exhibit';
import {
  getBatchActivityLabelPart,
  getActivityLabelText,
} from '../../../core/parts/activityLabels';
import { firstErrorLine, imageVerdict, lostCallVerdict } from '../../../core/parts/output';
import { getToolIconName, getToolMeta, summarizeSpan } from '../../../core/parts/outcome';
import { withoutArrivingMarkers, withoutMarkers } from '../../../core/markdown/markers';
import { hasPendingApprovalInPart, hasPendingAuthInPart } from '../../../core/pending';
import { getToolDisplayLabel, parseToolName } from '../../../core/parts/toolLabels';
import { boundIntentLabel, getToolCallIntent } from '../../../react/parts/intent';
import { artifactLine, isArtifactWriter } from '../../../core/parts/exhibit';
import { getSubmittedAskAnswer } from '../../../core/parts/questions';
import { awaitingRefusal } from '../../../react/parts/pause';
import { ASK_USER_QUESTION } from '../../../core/ask';

/** How often a live fold's header may repaint. A streamed intent moves the
 *  newest line on nearly every delta; the header is a glanceable status, not a
 *  transcript, so it takes the latest value at most twice a second. */
export const LIVE_ACTIVITY_THROTTLE_MS = 500;

export type LiveActivity = {
  /** The newest line of the span, or empty before anything nameable exists. */
  text: string;
  /** Identity of whatever produced `text`. A sentence still streaming keeps
   *  its source, so the header can extend it in place and reserve the ticker
   *  transition for a genuinely different line. */
  source: string;
  iconNames: string[];
  /** The call that the line is about, for what it reports outside the content array. */
  toolCallId?: string;
  /** Set while the newest line is a call still running with no intent of its
   *  own. Code cards name their startup from sandbox events that live outside
   *  the content array; the header reads the same signal for this call rather
   *  than unfolding the span to let the card say it. */
  pendingToolCallId?: string;
  /** Consecutive uses of the newest tool, including the current call. Above 1
   *  only while the line is the tool's own generic label, which is the only
   *  thing a count of that tool can modify. */
  comboCount: number;
  /** The generic line counts checks of a task rather than independent tool actions. */
  isBackgroundTaskCheck?: boolean;
  /** Failed and stopped calls anywhere in the span, not just the newest line. */
  outcome: SpanOutcome;
  /** All calls in the span, including ones still running. */
  total: number;
};

/** Every key a live header can say, so the host's typed `localize` fits. */
type LiveActivityKey =
  | ToolFriendlyNameKey
  | ArtifactLineKey
  | 'com_ui_exhibit_untitled'
  | 'com_ui_completed_function'
  | 'com_ui_preparing_action'
  | 'com_ui_running_action'
  | 'com_ui_running_var'
  | 'com_ui_background_finished'
  | 'com_ui_background_running'
  | 'com_ui_background_tasks_checked'
  | 'com_ui_background_tasks_checking'
  | 'com_ui_call_lost'
  | 'com_ui_call_lost_unanswered'
  | 'com_ui_call_lost_undelivered'
  | 'com_ui_cancelled'
  | 'com_ui_image_not_saved'
  | 'com_ui_image_partial_save'
  | 'com_ui_failed'
  | 'com_ui_failed_subject'
  | 'com_ui_not_run_subject'
  | 'com_ui_running'
  | 'com_ui_thinking'
  | 'com_ui_tool_call'
  | 'com_ui_tool_preparing';

type Localize = (phraseKey: LiveActivityKey, options?: TOptions) => string;

type LiveToolCall = Agents.ToolCall & { subagent_content?: StoredContentPart[] } & Pick<
    PartMetadata,
    'runStepStatus' | 'runStepClosedAt' | 'backgrounded'
  > & { progress?: number };

/**
 * The agents-shaped call — the only variant a live header can name. The
 * historical tool variants (code interpreter, retrieval, function) carry no
 * top-level `args`; a span made only of those is left unfolded.
 */
export const getStandardToolCall = (part: StoredContentPart): LiveToolCall | undefined => {
  if (part.type !== ContentTypes.TOOL_CALL) {
    return undefined;
  }
  const toolCall = part[ContentTypes.TOOL_CALL];
  /** A dispatcher call is named and counted as the tool it ran. */
  return toolCall != null && 'args' in toolCall
    ? resolveDisplayToolCall(toolCall as LiveToolCall)
    : undefined;
};

/**
 * True when the run is waiting on the reader: an unresolved approval, a
 * sign-in, or an open question. A live fold must never hold one of these — the
 * span renders unfolded until it clears.
 */
export function needsReader(part: StoredContentPart | undefined): boolean {
  if (part == null) {
    return false;
  }
  if (hasPendingApprovalInPart(part) || hasPendingAuthInPart(part)) {
    return true;
  }
  const toolCall = getStandardToolCall(part);
  if (toolCall == null) {
    return false;
  }
  if (toolCall.name === ASK_USER_QUESTION) {
    return (toolCall.output?.length ?? 0) === 0 && getSubmittedAskAnswer(part) === undefined;
  }
  /** A subagent's own calls can wait on the reader too, and the collapsed row
   *  unmounts the card that leads to them. */
  return Array.isArray(toolCall.subagent_content) && toolCall.subagent_content.some(needsReader);
}

/**
 * A tool's line, and whether it is the generic label rather than a line about
 * this one call. `generic` is what a repeat count may modify: `Running Code ×3`
 * counts runs of Code, while `Checking the PR head ×3` would claim that
 * sentence happened three times — a call that names its own work already says
 * which work it is doing, so the count only confuses it.
 */
type ToolLine = { text: string; generic: boolean };

function toolCallLine(
  part: StoredContentPart,
  toolCall: LiveToolCall,
  localize: Localize,
  serverNames: readonly string[],
  span: SpanSummary,
  findLabel?: FindToolLabel,
): ToolLine {
  const intent = getToolCallIntent(toolCall.args);
  /** The verdict comes from the resolver the group header uses, so a collapsed
   *  row can never read as a success while the card it hides shows a failure
   *  or a stop — whichever channel reported it. */
  const meta = span.metaOf(part);
  const words = meta?.label == null ? findLabel?.(toolCall.name ?? '') : undefined;
  const label =
    meta?.label ?? words?.name ?? getToolDisplayLabel(toolCall.name ?? '', localize, serverNames);
  if (meta?.cancelled === true) {
    return { text: localize('com_ui_cancelled'), generic: false };
  }
  if (meta?.failed === true) {
    /** Reads as the hidden card does: `ToolCall` uses the same template. */
    const subject = intent ?? label;
    return {
      text: subject ? localize('com_ui_failed_subject', { 0: subject }) : localize('com_ui_failed'),
      generic: false,
    };
  }
  if (meta?.notRun === true) {
    return {
      text: localize('com_ui_not_run_subject', {
        0: (intent ?? label) || localize('com_ui_tool_call'),
      }),
      generic: false,
    };
  }
  /** Ahead of the intent, as on `BashCall`/`ExecuteCode`: a returned handle
   *  is not a result, and "Ran …" would turn ongoing work into a success. */
  if (meta?.background != null) {
    return {
      text: localize(
        meta.background === 'running' ? 'com_ui_background_running' : 'com_ui_background_finished',
      ),
      generic: false,
    };
  }
  /** Ahead of the preparation line: the arguments are the artifact, so they are the whole wait. */
  if (isArtifactWriter(toolCall.name)) {
    const line = artifactLine(toolCall.name, toolCall.args, toolCall.output);
    const title = line.title ?? localize('com_ui_exhibit_untitled');
    return { text: intent ?? localize(line.key, { 0: title }), generic: false };
  }
  if (meta?.preparing === true) {
    return {
      text: label
        ? localize('com_ui_tool_preparing', { 0: label })
        : localize('com_ui_preparing_action'),
      generic: true,
    };
  }
  if (intent != null) {
    return { text: intent, generic: false };
  }
  if (toolCall.name === Constants.CHECK_BACKGROUND_TASK) {
    return {
      text: localize(
        meta?.hasOutput === true
          ? 'com_ui_background_tasks_checked'
          : 'com_ui_background_tasks_checking',
      ),
      generic: true,
    };
  }
  if (!label) {
    return { text: localize('com_ui_running_action'), generic: true };
  }
  if (meta?.unreported === true) {
    return { text: label, generic: true };
  }
  if (words) {
    return { text: meta?.hasOutput === true ? words.completed : words.running, generic: true };
  }
  return {
    text: localize(meta?.hasOutput === true ? 'com_ui_completed_function' : 'com_ui_running_var', {
      0: label,
    }),
    generic: true,
  };
}

/** Bounds the sentence scan on long reasoning, like the streaming peek. */
const REASONING_TAIL_CHARS = 1200;

/** How long a completed reasoning sentence holds the line before the next
 *  one may replace it. Sentences can close a few hundred milliseconds apart;
 *  a line that swaps that often cannot be read, and the header is there to be
 *  read, not to keep pace with the stream. */
export const LIVE_REASONING_HOLD_MS = 1000;

/** Where a markdown block ends: a blank line, the end of a heading's line, or
 *  the newline before a list item or heading, whose marker may still be the
 *  last thing written. Any other newline is a soft break inside a paragraph.
 *  Every branch starts at a newline, so the scan stays linear. */
const BLOCK_BREAK =
  /\n[ \t]*\n|\n(?<=(?:^|\n)[ \t]*#{1,6}[ \t][^\n]*\n)|\n(?=[ \t]*(?:[-*+•]|\d{1,3}[.)]|#{1,6})(?:\s|$))/g;

/** A bullet, a `1)` ordinal or a heading's marks opening a sentence. A `1.`
 *  ordinal never opens one: its mark ends a sentence of its own. */
const BLOCK_MARKER = /^(?:[-*+•]|\d{1,3}\)|#{1,6})\s+/;

/** A sentence says something only if it holds a letter. A list ordinal such
 *  as `5.` ends at a sentence mark too, and alone it says nothing. */
const LETTER = /\p{L}/u;

/**
 * The last COMPLETE sentence of a thought: the one that ends at the newest
 * sentence mark, never the one still being written. A line that grew word by
 * word read as disjointed fragments ("This is a simple greeting, not") and
 * was gone before it made sense; a finished sentence says one thing and stays
 * until the next is finished. Undefined until the first mark lands, so the
 * header keeps its generic line rather than showing a fragment.
 *
 * The thought is markdown, and the header is one line of plain text: a list
 * ordinal is not a sentence, a bullet or the block above is not part of one,
 * and citation anchors render as source chips that a line of text cannot
 * show. Once those are gone, a mark that ends nothing worded keeps the last
 * sentence that did.
 *
 * Preview offsets are not activity identities: a sliding window, whitespace
 * or a resumed snapshot can move them without starting a new thought.
 */
function lastReasoningSentence(reasoning: string): string | undefined {
  const text = reasoning
    .slice(-REASONING_TAIL_CHARS)
    .replace(/^\s*<think>\s*/, '')
    .replace(/\s*<\/think>\s*$/, '');
  /** Anchors sit right after the mark they cite, so they are removed before
   *  the marks are read. */
  const tail = withoutMarkers(text).trimEnd();
  if (!tail) {
    return undefined;
  }
  /** A Latin mark closes a sentence only when followed by space or the end
   *  of the text, so "3.5" and "v2.1" stay whole; CJK marks need no space.
   *  The next sentence starts where the space after a mark ends. */
  const boundary = /[.!?](?:\s+|$)|[。！？]\s*/g;
  const marks: number[] = [];
  const starts: number[] = [0];
  for (let match = boundary.exec(tail); match != null; match = boundary.exec(tail)) {
    marks.push(match.index);
    starts.push(match.index + match[0].length);
  }
  /** Where each block starts: a sentence starts no earlier than the block it
   *  ends in. Every break consumes a newline, so none is empty. */
  const blocks: number[] = [];
  BLOCK_BREAK.lastIndex = 0;
  for (let found = BLOCK_BREAK.exec(tail); found != null; found = BLOCK_BREAK.exec(tail)) {
    blocks.push(BLOCK_BREAK.lastIndex);
  }
  /** Read back from the newest mark, so a long thought builds one or two
   *  candidates rather than all of them. */
  let block = blocks.length - 1;
  for (let index = marks.length - 1; index >= 0; index -= 1) {
    const mark = marks[index];
    while (block >= 0 && blocks[block] > mark) {
      block -= 1;
    }
    const from = Math.max(starts[index], block >= 0 ? blocks[block] : 0);
    /** The mark itself is one code unit in both scripts. */
    const sentence = tail
      .slice(from, mark + 1)
      .trim()
      .replace(BLOCK_MARKER, '');
    if (LETTER.test(sentence)) {
      return boundIntentLabel(sentence);
    }
  }
  return undefined;
}

/**
 * The live header would animate a rejected call until the stream catches up.
 * A foreground subagent also needs its own live surface:
 * the ticker and the terminal error/stop state come from the subagent progress
 * atom, not from the outer tool-call part, so a folded header could not follow
 * it. The span stays unfolded until the subagent settles.
 */
function needsOwnRow(part: StoredContentPart): boolean {
  const toolCall = getStandardToolCall(part);
  if (awaitingRefusal(toolCall)) return true;
  return (
    toolCall?.name === Constants.SUBAGENT &&
    (toolCall.output?.length ?? 0) === 0 &&
    toolCall.progress !== 1 &&
    toolCall.runStepStatus == null
  );
}

/** True when a live fold cannot stand for this part right now. */
export function blocksLiveFold(part: StoredContentPart | undefined): boolean {
  if (part == null) {
    return false;
  }
  return needsReader(part) || needsOwnRow(part);
}

/** Icons the header stack can show. */
const MAX_LIVE_ICONS = 4;

/** How far back from the tail the icon scan looks. This runs on every streamed
 *  delta, so its cost must not grow with the run; the stack then shows the
 *  tools of the recent stretch, which is also what the line beside it names. */
const LIVE_ICON_WINDOW = 24;

/**
 * Tool names for a span's icon stack, oldest first, read from a fixed window
 * behind the tail so the cost does not grow with the run.
 */
export function getSpanIconNames(parts: ReadonlyArray<StoredContentPart | undefined>): string[] {
  const icons = new Set<string>();
  const floor = Math.max(0, parts.length - LIVE_ICON_WINDOW);
  for (let position = parts.length - 1; position >= floor; position -= 1) {
    if (icons.size === MAX_LIVE_ICONS) {
      break;
    }
    const part = parts[position];
    const toolCall = part == null ? undefined : getStandardToolCall(part);
    if (toolCall != null) {
      const name = toolCall.name ?? '';
      icons.add(getToolIconName(name, toolCall.args, toolCall.output));
      continue;
    }
    const legacy = part == null ? null : getToolMeta(part);
    if (legacy != null) {
      icons.add(legacy.iconName);
    }
  }
  return Array.from(icons).reverse();
}

/** A call still running whose line is only the generic one: no intent, no
 *  verdict, no background state. */
function isAwaitingStartup(
  part: StoredContentPart,
  toolCall: LiveToolCall,
  span: SpanSummary,
): boolean {
  const meta = span.metaOf(part);
  return (
    toolCall.id != null &&
    meta != null &&
    !meta.hasOutput &&
    !meta.failed &&
    !meta.cancelled &&
    meta.background == null &&
    !meta.preparing &&
    getToolCallIntent(toolCall.args) == null
  );
}

function newestLine(
  parts: ReadonlyArray<StoredContentPart | undefined>,
  localize: Localize,
  serverNames: readonly string[],
  span: SpanSummary,
  preferLabels: boolean,
  findLabel?: FindToolLabel,
): Pick<
  LiveActivity,
  'text' | 'source' | 'toolCallId' | 'pendingToolCallId' | 'comboCount' | 'isBackgroundTaskCheck'
> {
  for (let position = parts.length - 1; position >= 0; position -= 1) {
    const part = parts[position];
    if (part == null) {
      continue;
    }
    if (part.type === ContentTypes.THINK) {
      /** Reached before any call or label, this thought IS the tail: the
       *  model is reasoning about its next step. Its generated label names it
       *  open or collapsed, as it names the thought's own row; the deployment
       *  asked for that summary, and a line of raw reasoning is markdown cut
       *  out of context. */
      const think = typeof part.think === 'string' ? part.think : (part.think?.value ?? '');
      /** Encrypted reasoning has no sentence to preview, and a label generated
       *  from it before labels skipped encoded payloads describes the payload. */
      const opaque = isOpaqueReasoning(think);
      /** The live header only exists while the run streams. */
      const reasoning = readableReasoning(think, true);
      const label = opaque ? undefined : part.reasoning_label?.trim();
      if (label) {
        return { text: label, source: `think:${position}`, comboCount: 1 };
      }
      /** Open, the text is on screen, and a header repeating a line of it
       *  under the reader's eyes is noise; the generic thinking line is what
       *  the grouped thought row itself says. */
      if (preferLabels) {
        continue;
      }
      /** Until a label lands, or with labels off, the multi-line peek stays
       *  inside the fold, so the header previews the thought one sentence at
       *  a time. */
      const sentence = lastReasoningSentence(reasoning);
      if (sentence != null) {
        return { text: sentence, source: `think:${position}`, comboCount: 1 };
      }
      if (think.trim()) {
        return { text: localize('com_ui_thinking'), source: `think:${position}`, comboCount: 1 };
      }
      continue;
    }
    if (part.type === ContentTypes.TEXT) {
      /** Only short commentary can sit inside a fold. It is the model talking
       *  about what it is doing, which is exactly what this line is for —
       *  leaving it unnamed would hold a stale call on screen while new prose
       *  piles up behind the disclosure. */
      const value = typeof part.text === 'string' ? part.text : (part.text?.value ?? '');
      const commentary = preferLabels ? undefined : boundIntentLabel(withoutArrivingMarkers(value));
      if (commentary != null) {
        return { text: commentary, source: `text:${position}`, comboCount: 1 };
      }
      continue;
    }
    const labelText = getActivityLabelText(getBatchActivityLabelPart(part));
    if (labelText) {
      return { text: labelText, source: `label:${position}`, comboCount: 1 };
    }
    const toolCall = getStandardToolCall(part);
    /** A call's line, intent or generic, is the text of its own row, so an
     *  open card walks past it to the newest label instead. */
    if (toolCall != null && preferLabels) {
      continue;
    }
    if (toolCall != null) {
      const line = toolCallLine(part, toolCall, localize, serverNames, span, findLabel);
      return {
        text: line.text,
        /** Provider ids repeat across batches, so the position is part of the
         *  identity: a second call reusing an id is a new line, not the first
         *  one still growing. */
        source: `tool:${toolCall.id ?? ''}:${position}`,
        /** Counted for the generic label alone: as soon as the call names its
         *  own work, or reports how it ended, the count has nothing left to
         *  multiply and reads as a claim about that sentence. */
        comboCount: line.generic ? Math.max(1, span.trailingToolCount) : 1,
        ...(toolCall.name === Constants.CHECK_BACKGROUND_TASK && { isBackgroundTaskCheck: true }),
        ...(toolCall.id && { toolCallId: toolCall.id }),
        ...(isAwaitingStartup(part, toolCall, span) && { pendingToolCallId: toolCall.id }),
      };
    }
  }
  /** An open card with no label yet is titled by a line no row uses. */
  if (preferLabels && parts.some((part) => part != null)) {
    return { text: localize('com_ui_running'), source: 'running', comboCount: 1 };
  }
  return { text: '', source: '', comboCount: 1 };
}

/**
 * The newest nameable activity in a span: the last tool call's own line (its
 * streamed intent, else the generic text its card would show), a filled batch
 * label once one lands after it, or the thought streaming after both (its
 * generated label, else its newest finished sentence). Later parts win, so the
 * header always reads as the bottom line of the list it stands for. A repeat
 * count rides the generic label only, never a line that names one call.
 *
 * Runs on every streamed delta. Outcomes and the tool combo share one full-span
 * pass so late failures cannot disappear; the line stops at the newest nameable
 * part and icons only inspect a fixed tail window.
 */
export function getLiveActivity(
  parts: ReadonlyArray<StoredContentPart | undefined>,
  localize: Localize,
  serverNames: readonly string[],
  attachmentsById?: Record<string, TAttachment[] | undefined>,
  /** Name the span by its newest generated LABEL alone: a batch label or a
   *  thought's label, else a generic running line. Never a call's intent, a
   *  reasoning sentence, commentary or the generic thinking line, since each
   *  of those is the text of a row. For a header whose rows are on screen,
   *  where quoting any of them back is repetition. */
  preferLabels = false,
  /** The host's words for a tool, said instead of its server's name. */
  findLabel?: FindToolLabel,
  recovered?: ReadonlySet<string>,
): LiveActivity {
  const span = summarizeSpan(parts, attachmentsById, recovered);
  return {
    ...newestLine(parts, localize, serverNames, span, preferLabels, findLabel),
    outcome: { failed: span.failed, cancelled: span.cancelled },
    total: span.total,
    iconNames: getSpanIconNames(parts),
  };
}

export type FailedLine = {
  /** The row's own failed label: `Failed: <intent or tool>`. */
  text: string;
  /** The first line of what the tool returned, with the error prefix removed. A remote agent's
   *  step has none, as on its card: those words are not ours. */
  detail: string;
  iconName: string;
  /** The failure time, if the host recorded it. Detached tasks use settlement, not dispatch. */
  failedAt?: number | Date;
};

/**
 * Every failed call in a span, in order, as the line its card shows plus the
 * first line of its error. A collapsed header peeks the first of these so the
 * failure is readable without unfolding; the count of the rest rides beside it.
 */
export function getFailedLines(
  parts: ReadonlyArray<StoredContentPart | undefined>,
  localize: Localize,
  serverNames: readonly string[],
  attachmentsById?: Record<string, TAttachment[] | undefined>,
): FailedLine[] {
  const span = summarizeSpan(parts, attachmentsById);
  const lines: FailedLine[] = [];
  for (const part of parts) {
    if (part == null) {
      continue;
    }
    const meta = span.metaOf(part);
    const toolCall = getStandardToolCall(part);
    if (meta?.failed !== true || toolCall == null) {
      continue;
    }
    /** Named as the ROW names itself, since the peek stands in for the row:
     *  the model's intent, else the bare tool for an MCP call (`ToolCall`
     *  shows the server as a subtitle), else the tool's display label. The
     *  live ticker names the server instead, as its group header does. */
    const parsed = parseToolName(toolCall.name ?? '', serverNames);
    const subject =
      getToolCallIntent(toolCall.args) ??
      meta.label ??
      (parsed.mcpServer ? parsed.toolName : getToolDisplayLabel(parsed.raw, localize, serverNames));
    const failedAt =
      toolCall.backgroundTask?.settledAt ??
      (meta.background != null || toolCall.backgrounded ? undefined : toolCall.runStepClosedAt);
    lines.push({
      text: subject ? localize('com_ui_failed_subject', { 0: subject }) : localize('com_ui_failed'),
      detail:
        toolCall.name === A2A_STEP_TOOL
          ? ''
          : (imageVerdict(toolCall.output, localize) ??
            lostCallVerdict(toolCall.output, localize) ??
            firstErrorLine(toolCall.output)),
      iconName: meta.iconName,
      ...(failedAt != null && { failedAt }),
    });
  }
  return lines;
}
