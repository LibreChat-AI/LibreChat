import { formatMessage } from '@librechat/agents';
import type { MessageContentComplex } from '@librechat/agents';
import type { TMessage } from 'librechat-data-provider';
import type { HistoryContextInput, HistoryLedger } from './contextUpdates';
import type { TextPolicy } from '~/protection/private/redact';
import type { countFormattedMessageTokens } from './client';
import type { EventTrigger } from './events/turn';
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
import { isStableContextEnabled } from './promptCache';
import { readTextPolicy } from './policy';

type HistoryRow = Parameters<typeof formatMessage>[0]['message'] &
  Pick<TMessage, 'tokenCount' | 'files' | 'quotes' | 'trigger'> & {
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

/** Adds what the model reads with a message's text: its files, quotes and event. */
export function addMessageExtras(
  message: PromptRow,
  row: Pick<HistoryRow, 'fileContext' | 'quotes'> & { trigger?: EventTrigger },
  files: TMessage['files'],
  policy: TextPolicy,
): ReturnType<typeof appendEvent> {
  if (row.fileContext) prependFileContext(message, row.fileContext);
  if (Array.isArray(row.quotes) && row.quotes.length > 0) prependQuotes(message, row.quotes);
  const event = appendEvent(message, row.trigger, policy);
  applyAttachmentOnlyText(message, files);
  return event;
}

/** Media stands beside the parts of a stored question. The formatter keeps the text only of a
 *  question that is one string, and one of an API request is stored as parts. An empty text part
 *  is left out, as the formatter does: strict providers refuse the request over it. */
function keepParts(message: PromptRow, stored: HistoryRow['content']): void {
  const { content } = message;
  if (!Array.isArray(stored) || !Array.isArray(content) || content === stored) return;
  const own = stored.filter(
    (part) => !('text' in part) || typeof part.text !== 'string' || part.text.trim() !== '',
  );
  message.content = [...own, ...content.filter((part) => !stored.includes(part))];
}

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
  req: { config?: Parameters<typeof readTextPolicy>[0] };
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
  /** Renders deferred context updates (and any late ledger) after retrieval; returns added tokens. */
  complete: (
    prompt: PromptRow[],
    counts: Record<number, number>,
    rag?: string,
    lateLedger?: HistoryLedger,
  ) => number;
} {
  const policy = readTextPolicy(req?.config);
  const deferAll = ledger == null && isStableContextEnabled(req?.config);
  const note = deferAll ? undefined : createHistoryContextNote({ req, messages, agents, ledger });
  const deferred = ledger?.deferredIndex;
  const deferredIndices = new Set<number>(deferred != null ? [deferred] : []);
  const original: Array<PromptRow['content']> = [];
  const copies: PromptRow[] = [];
  const rebuild: Array<{ row: HistoryRow; files: TMessage['files'] }> = [];
  let needsMemory = false;

  function base(row: HistoryRow): PromptRow {
    const message = formatMessage({ message: row, userName, assistantName }) as PromptRow;
    keepParts(message, row.content);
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
      const hasQuotes = Array.isArray(row.quotes) && row.quotes.length > 0;
      const event = addMessageExtras(message, row, files, policy);

      const isDeferred = deferAll ? row.isCreatedByUser === true : i === deferred;
      if (isDeferred) {
        deferredIndices.add(i);
      }
      const context = isDeferred ? undefined : note?.(row, i);
      const before = message.content;
      prependContextText(message, context, '\n\n');
      const droppedSummary = dropUnusableSummaryParts(message);
      const droppedToolCalls = dropUnresolvedToolCallParts(message);
      const differs = hasFile || droppedSummary || droppedToolCalls || context != null;
      needsMemory ||= hasFile || event.memoryCopy || context != null || isDeferred;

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
    memory(prompt) {
      if (!needsMemory) return null;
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
    complete(prompt, counts, rag, lateLedger) {
      if (deferredIndices.size === 0) {
        return 0;
      }
      const activeLedger = lateLedger ?? ledger;
      const activeNote =
        lateLedger !== undefined || deferAll
          ? createHistoryContextNote({ req, messages, agents, ledger: activeLedger })
          : note;
      if (activeNote == null) {
        return 0;
      }
      activeLedger?.setRetrievedContext?.(rag);
      if (activeLedger?.setTokenCounts != null) {
        const estimatedCounts: Record<number, number> = { ...counts };
        if (activeLedger.previewLines != null) {
          const previewNote = createHistoryContextNote({
            req,
            messages,
            agents,
            ledger: { segment: activeLedger.segment, lines: activeLedger.previewLines },
          });
          if (previewNote != null) {
            for (const i of deferredIndices) {
              const message = prompt[i];
              if (message == null) {
                continue;
              }
              const context = previewNote(messages[i], i);
              if (context == null) {
                continue;
              }
              const before = countTokens(message, encoding);
              const updated = { ...message };
              prependContextText(updated, context, '\n\n');
              const added = positiveCount(countTokens(updated, encoding) - before);
              estimatedCounts[i] = (estimatedCounts[i] ?? 0) + added;
            }
          }
        }
        activeLedger.setTokenCounts(estimatedCounts);
      }
      let total = 0;
      for (const i of deferredIndices) {
        const message = prompt[i];
        if (message == null) {
          continue;
        }
        const context = activeNote(messages[i], i);
        if (context == null) {
          continue;
        }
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
