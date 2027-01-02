import { formatMessage } from '@librechat/agents';
import { ContentTypes, withoutFilePlaceholders } from 'librechat-data-provider';
import type { MessageContentComplex } from '@librechat/agents';
import type { TMessage } from 'librechat-data-provider';
import type { HistoryContextInput, HistoryLedger } from './contextUpdates';
import type { TextPolicy } from '~/protection/private/redact';
import type { countFormattedMessageTokens } from './client';
import type { NoteFilters } from './hooks/submission';
import type { SentFiles } from '~/files/encode/utils';
import type { Retrieved } from '~/files/rag/context';
import type { EventTrigger } from './events/turn';
import {
  appendEvent,
  prependQuotes,
  appendPluginNotes,
  prependFileContext,
  prependContextText,
  applyAttachmentOnlyText,
} from './client';
import { dropUnresolvedToolCallParts, stripUnresolvedToolCallParts } from './truncation';
import { createHistoryContextNote } from './contextUpdates';
import { partitionRequestAttachments } from './attachments';
import { dropUnusableSummaryParts } from './compaction';
import { filterPluginNotes } from './hooks/submission';
import { describeToolFiles } from '~/files/context';
import { sentFileIds } from '~/files/encode/utils';
import { readTextPolicy } from './policy';

type HistoryRow = Parameters<typeof formatMessage>[0]['message'] &
  SentFiles &
  Pick<TMessage, 'tokenCount' | 'files' | 'quotes' | 'trigger' | 'pluginContext'> & {
    id?: string;
    messageId?: string;
    fileContext?: string | null;
    isCreatedByUser?: boolean;
    createdAt?: Date | string;
  };

export type PromptRow = {
  role: string;
  content: string | MessageContentComplex[];
  name?: string;
  messageId?: string;
};

/** The row without the placeholders of the files that are sent with it. */
function withoutSentPlaceholders(row: HistoryRow): HistoryRow {
  const sent = row[sentFileIds];
  if (!sent || !Array.isArray(row.content)) return row;
  const files = row.files?.filter(({ file_id }) => file_id != null && sent.has(file_id));
  const content = withoutFilePlaceholders(row.content, files);
  return content === row.content ? row : { ...row, content: Object.values(content ?? []) };
}

/** Adds what the model reads with a message's text: its files, quotes, event and plugin notes. */
export function addMessageExtras(
  message: PromptRow,
  row: Pick<HistoryRow, 'fileContext' | 'quotes' | 'pluginContext'> & {
    trigger?: EventTrigger;
    /** Names the message's files that only tools open. */
    toolFiles?: string;
  },
  files: TMessage['files'],
  policy: TextPolicy,
  config: NoteFilters | undefined,
): ReturnType<typeof appendEvent> {
  if (row.fileContext) prependFileContext(message, row.fileContext);
  if (Array.isArray(row.quotes) && row.quotes.length > 0) prependQuotes(message, row.quotes);
  const event = appendEvent(message, row.trigger, policy);
  applyAttachmentOnlyText(message, files);
  prependContextText(message, row.toolFiles);
  const notes = appendPluginNotes(message, filterPluginNotes(row.pluginContext, config));
  return {
    recount: event.recount || notes.recount,
    memoryCopy: event.memoryCopy || notes.memoryCopy,
  };
}

/** Whether the steers of an answer carry what plugins added, which memory does not learn from. */
const hasSteerNotes = (content: PromptRow['content']): boolean =>
  Array.isArray(content) &&
  content.some((part) => part?.type === ContentTypes.STEER && 'pluginContext' in part);

function positiveCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? count : 0;
}

/**
 * What the model reads before the user messages at `indices`, by index. Rendered once the size of
 * the history is known, so that a change announced on a message that no longer fits is said again.
 */
export function renderHistoryNotes({
  note,
  prompt,
  counts,
  indices,
  encoding,
  countTokens,
  ...history
}: HistoryContextInput & {
  note: NonNullable<ReturnType<typeof createHistoryContextNote>>;
  prompt: readonly PromptRow[];
  counts: Readonly<Record<number, number>>;
  indices: Iterable<number>;
  encoding: Parameters<typeof countFormattedMessageTokens>[1];
  countTokens: typeof countFormattedMessageTokens;
}): Map<number, string> {
  const { messages, ledger } = history;
  const shown = [...indices].filter((i) => prompt[i] != null);
  /** The counts tell which earlier messages still fit, so a first message needs none. */
  if (messages.length > 1 && ledger?.setTokenCounts != null) {
    const estimated: Record<number, number> = { ...counts };
    const preview =
      ledger.previewLines &&
      createHistoryContextNote({
        ...history,
        ledger: { segment: ledger.segment, lines: ledger.previewLines },
      });
    for (const i of preview ? shown : []) {
      const context = preview?.(messages[i], i);
      if (context == null) {
        continue;
      }
      const updated = { ...prompt[i] };
      prependContextText(updated, context, '\n\n');
      const added = positiveCount(
        countTokens(updated, encoding) - countTokens(prompt[i], encoding),
      );
      estimated[i] = (estimated[i] ?? 0) + added;
    }
    ledger.setTokenCounts(estimated);
  }
  const notes = new Map<number, string>();
  for (const i of shown) {
    const context = note(messages[i], i);
    if (context != null) {
      notes.set(i, context);
    }
  }
  return notes;
}

/** Assemble provider-only context and keep its token budget separate from stored and memory text. */
export function createHistoryPrompt({
  req,
  messages,
  agents,
  ledger,
  encoding,
  countTokens,
  userName,
  assistantName,
  isVisionModel,
  excludedFiles,
  resendFiles,
}: Omit<HistoryContextInput, 'messages' | 'req'> & {
  req: HistoryContextInput['req'] & {
    config?: NoteFilters & Parameters<typeof readTextPolicy>[0];
    body?: { files?: readonly { file_id?: string }[] };
  };
  messages: readonly HistoryRow[];
  encoding: Parameters<typeof countFormattedMessageTokens>[1];
  countTokens: typeof countFormattedMessageTokens;
  userName?: string;
  assistantName?: string;
  isVisionModel?: boolean;
  /** Files that the chat leaves out. */
  excludedFiles?: readonly string[];
  /** `false`: earlier messages go without their files. */
  resendFiles?: boolean;
}): {
  format: (
    row: HistoryRow,
    index: number,
    files?: TMessage['files'],
  ) => {
    message: PromptRow;
    stored: number;
    prompt: number;
    recounted: boolean;
  };
  /**
   * The history for the memory step, without what only the model is told. Null when that step is
   * off or can read the prompt itself. Call it after `complete`, which adds such text.
   */
  memory: (prompt: PromptRow[], active?: boolean) => PromptRow[] | null;
  /** Renders deferred context updates (and any late ledger) after retrieval; returns added tokens. */
  complete: (
    prompt: PromptRow[],
    counts: Record<number, number>,
    retrieved?: Retrieved,
    lateLedger?: HistoryLedger,
  ) => number;
} {
  const policy = readTextPolicy(req?.config);
  const deferAll = ledger == null;
  const note = deferAll ? undefined : createHistoryContextNote({ req, messages, agents, ledger });
  const deferred = ledger?.deferredIndex;
  const deferredIndices = new Set<number>(deferred != null ? [deferred] : []);
  const original: Array<PromptRow['content']> = [];
  const copies: PromptRow[] = [];
  const rebuild: Array<{ row: HistoryRow; files: TMessage['files'] }> = [];
  let needsMemory = false;

  function base(row: HistoryRow): PromptRow {
    const shown = withoutSentPlaceholders(row);
    const message = formatMessage({ message: shown, userName, assistantName }) as PromptRow;
    const id = row.messageId ?? row.id;
    if (typeof id === 'string' && id.length > 0) message.messageId = id;
    return message;
  }

  /**
   * The current message has no files of its own yet. Its turn also passes files of earlier
   * messages, for the tools, so only those that the request names belong to it.
   */
  function readToolFiles(
    row: HistoryRow,
    index: number,
    files: TMessage['files'],
  ): string | undefined {
    const earlier = index < messages.length - 1;
    if (row.isCreatedByUser !== true || (earlier && resendFiles === false)) return undefined;
    const own = row.files ?? partitionRequestAttachments(files ?? [], req?.body?.files ?? []).named;
    return describeToolFiles(own.filter((file) => !excludedFiles?.includes(file?.file_id ?? '')));
  }

  function canonical(row: HistoryRow, files: TMessage['files']): PromptRow {
    const message = base(row);
    if (Array.isArray(row.quotes) && row.quotes.length > 0) prependQuotes(message, row.quotes);
    applyAttachmentOnlyText(message, files);
    return message;
  }

  return {
    format(row, i, files) {
      const message = base(row);
      const toolFiles = readToolFiles(row, i, files);
      const hasFile = Boolean(row.fileContext || toolFiles);
      const hasQuotes = Array.isArray(row.quotes) && row.quotes.length > 0;
      const event = addMessageExtras(message, { ...row, toolFiles }, files, policy, req?.config);

      const isDeferred = deferAll ? row.isCreatedByUser === true : i === deferred;
      if (isDeferred) {
        deferredIndices.add(i);
      }
      const context = isDeferred ? undefined : note?.(row, i);
      const before = message.content;
      prependContextText(message, context, '\n\n');
      const droppedSummary = dropUnusableSummaryParts(message);
      const droppedToolCalls = dropUnresolvedToolCallParts(message);
      const differs =
        hasFile ||
        withoutSentPlaceholders(row) !== row ||
        droppedSummary ||
        droppedToolCalls ||
        context != null;
      needsMemory ||= hasFile || event.memoryCopy || context != null || hasSteerNotes(before);

      const db = positiveCount(Number(row.tokenCount));
      const recounted =
        db === 0 ||
        Boolean(isVisionModel && (row.image_urls || row.files)) ||
        hasQuotes ||
        event.recount;
      let stored = db;
      if (recounted && differs) {
        copies[i] =
          hasFile || event.memoryCopy ? canonical(row, files) : { ...message, content: before };
        stored = countTokens(copies[i], encoding);
      } else if (recounted) {
        stored = countTokens(message, encoding);
      }

      if (copies[i] == null) {
        if (hasFile || event.memoryCopy) {
          rebuild[i] = { row, files };
        } else if (differs || isDeferred || Array.isArray(before) || i === messages.length - 1) {
          // Later provider-only media and document transforms replace content, never mutate it.
          original[i] = before;
        }
      }
      return {
        message,
        stored: positiveCount(stored),
        prompt: positiveCount(differs ? countTokens(message, encoding) : stored),
        recounted,
      };
    },
    memory(prompt, active = true) {
      if (!active || !needsMemory) return null;
      return stripUnresolvedToolCallParts(
        prompt.map((message, i) => {
          if (copies[i] != null) return copies[i];
          const entry = rebuild[i];
          if (entry != null) return canonical(entry.row, entry.files);
          return i in original && original[i] !== message.content
            ? { ...message, content: original[i] }
            : message;
        }),
      );
    },
    complete(prompt, counts, retrieved, lateLedger) {
      const activeLedger = lateLedger ?? ledger;
      const failed = retrieved?.files?.find((file) => 'error' in file);
      if (failed && activeLedger == null) {
        throw failed.error;
      }
      if (deferredIndices.size === 0) {
        return 0;
      }
      const activeNote =
        lateLedger !== undefined || deferAll
          ? createHistoryContextNote({ req, messages, agents, ledger: activeLedger })
          : note;
      if (activeNote == null) {
        return 0;
      }
      /** Loaded messages name only those of their files that still exist. */
      const earlier = resendFiles === false ? [] : messages.flatMap(({ files }) => files ?? []);
      const readable = earlier.flatMap(({ file_id }) =>
        file_id != null && !excludedFiles?.includes(file_id) ? [file_id] : [],
      );
      activeLedger?.setRetrievedContext?.(retrieved, readable.concat(retrieved?.fileIds ?? []));
      const notes = renderHistoryNotes({
        req,
        messages,
        agents,
        ledger: activeLedger,
        note: activeNote,
        prompt,
        counts,
        indices: deferredIndices,
        encoding,
        countTokens,
      });
      needsMemory ||= notes.size > 0;
      let total = 0;
      for (const [i, context] of notes) {
        const message = prompt[i];
        const before = countTokens(message, encoding);
        const updated = { ...message };
        prependContextText(updated, context, '\n\n');
        prompt[i] = updated;
        const added = positiveCount(countTokens(updated, encoding) - before);
        counts[i] = (counts[i] ?? 0) + added;
        total += added;
      }
      return total;
    },
  };
}
