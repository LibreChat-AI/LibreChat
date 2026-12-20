import { formatMessage } from '@librechat/agents';
import type { MessageContentComplex } from '@librechat/agents';
import type { TMessage } from 'librechat-data-provider';
import type { HistoryContextInput } from './contextUpdates';
import type { countFormattedMessageTokens } from './client';
import {
  appendEvent,
  prependQuotes,
  prependFileContext,
  prependContextText,
  applyAttachmentOnlyText,
} from './client';
import { dropUnresolvedToolCallParts, stripUnresolvedToolCallParts } from './truncation';
import { createHistoryContextNote } from './contextUpdates';
import { dropUnusableSummaryParts } from './compaction';

type HistoryRow = Parameters<typeof formatMessage>[0]['message'] &
  Pick<TMessage, 'tokenCount' | 'files' | 'quotes' | 'trigger'> & {
    id?: string;
    messageId?: string;
    fileContext?: string | null;
    isCreatedByUser?: boolean;
    createdAt?: Date | string;
  };

type PromptRow = {
  role: string;
  content: string | MessageContentComplex[];
  name?: string;
  messageId?: string;
};

function positiveCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? count : 0;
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
}: Omit<HistoryContextInput, 'messages'> & {
  messages: readonly HistoryRow[];
  encoding: Parameters<typeof countFormattedMessageTokens>[1];
  countTokens: typeof countFormattedMessageTokens;
  userName?: string;
  assistantName?: string;
  isVisionModel?: boolean;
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
  memory: (prompt: PromptRow[]) => PromptRow[] | null;
  /** Renders the update `ledger` deferred until retrieval; returns the prompt tokens it adds. */
  complete: (prompt: PromptRow[], counts: Record<number, number>, rag?: string) => number;
} {
  const note = createHistoryContextNote({ req, messages, agents, ledger });
  const deferred = ledger?.deferredIndex;
  const original: Array<PromptRow['content']> = [];
  const copies: PromptRow[] = [];
  const rebuild: Array<{ row: HistoryRow; files: TMessage['files'] }> = [];
  let needsMemory = false;

  function base(row: HistoryRow): PromptRow {
    const message = formatMessage({ message: row, userName, assistantName }) as PromptRow;
    const id = row.messageId ?? row.id;
    if (typeof id === 'string' && id.length > 0) message.messageId = id;
    return message;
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
      const hasFile = Boolean(row.fileContext);
      if (hasFile) prependFileContext(message, row.fileContext);
      const hasQuotes = Array.isArray(row.quotes) && row.quotes.length > 0;
      if (hasQuotes) prependQuotes(message, row.quotes);
      const event = appendEvent(message, row.trigger);
      applyAttachmentOnlyText(message, files);

      const context = i === deferred ? undefined : note?.(row, i);
      const before = message.content;
      prependContextText(message, context, '\n\n');
      const droppedSummary = dropUnusableSummaryParts(message);
      const droppedToolCalls = dropUnresolvedToolCallParts(message);
      const differs = hasFile || droppedSummary || droppedToolCalls || context != null;
      needsMemory ||= hasFile || event.memoryCopy || context != null || i === deferred;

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
        } else if (differs || Array.isArray(before) || i === messages.length - 1) {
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
    memory(prompt) {
      if (!needsMemory) return null;
      return stripUnresolvedToolCallParts(
        prompt.map((message, i) => {
          if (copies[i] != null) return copies[i];
          const entry = rebuild[i];
          if (entry != null) return canonical(entry.row, entry.files);
          return i in original && (i === deferred || original[i] !== message.content)
            ? { ...message, content: original[i] }
            : message;
        }),
      );
    },
    complete(prompt, counts, rag) {
      const message = deferred != null ? prompt[deferred] : undefined;
      if (deferred == null || message == null || note == null) {
        return 0;
      }
      ledger?.setRetrievedContext?.(rag);
      const context = note(messages[deferred], deferred);
      if (context == null) {
        return 0;
      }
      const before = countTokens(message, encoding);
      prependContextText(message, context, '\n\n');
      const added = positiveCount(countTokens(message, encoding) - before);
      counts[deferred] = (counts[deferred] ?? 0) + added;
      return added;
    },
  };
}
