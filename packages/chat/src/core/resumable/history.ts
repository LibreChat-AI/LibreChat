import type { TMessage } from 'librechat-data-provider';
import type { TerminalContext } from './terminal';
import type { ResumableHost } from './host';
import { supportsGenerationProtocolV2, GENERATION_PROTOCOL_VERSION } from '../protocol';
import { handoffToReplacement } from './terminal';
import { isEmptyContentPart } from '../content';

const HISTORY_RETRY_MS = 30_000;
const HISTORY_RETRIES = 2;

/** The server refused the read, and answers the same way again: only an outage is waited out. */
function isRefused(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 401 || status === 403 || status === 404;
}

/** Closing the transport leaves reconciliation alive. Leaving the pane cancels its wait. */
function waitForHistoryRetry({ sub }: TerminalContext): Promise<void> {
  const {
    signal,
    run: { scheduler },
  } = sub;
  return new Promise((resolve) => {
    const onAbort = () => {
      scheduler.clearTimeout(timer);
      resolve();
    };
    const timer = scheduler.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, HISTORY_RETRY_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
    }
  });
}

/** Read durable messages under the attachment that owns reconciliation. The terminal receipt
 * stays local while status is checked again. It cannot replace a live or newer generation. */
export async function readTerminalHistory(
  ctx: TerminalContext,
  conversationId: string,
  { fallback, retry, epoch }: { fallback?: boolean; retry: boolean; epoch?: number },
): Promise<{ deferred: boolean; messages?: TMessage[] }> {
  const { sub, host } = ctx;
  for (let attempt = 0; attempt <= HISTORY_RETRIES; attempt++) {
    if (!sub.isCurrent()) return { deferred: true };
    if (attempt > 0) {
      await waitForHistoryRetry(ctx);
      if (!sub.isCurrent()) return { deferred: true };
      try {
        const status = await host.fetchStatus(conversationId);
        if (!sub.isCurrent()) return { deferred: true };
        const reportedEpoch = status.createdAt ?? status.terminalOutcome?.createdAt;
        const outcome = status.terminalOutcome?.status ?? status.status;
        if (
          status.active !== false ||
          outcome === 'aborted' ||
          outcome === 'error' ||
          (reportedEpoch != null && reportedEpoch !== epoch) ||
          (sub.generationProtocolVersion === GENERATION_PROTOCOL_VERSION &&
            !supportsGenerationProtocolV2(status))
        ) {
          const handedOff = await handoffToReplacement(ctx, conversationId, status);
          if (!handedOff && sub.isCurrent()) sub.scheduleReattach(250);
          return { deferred: true };
        }
      } catch {
        continue;
      }
    }

    try {
      await host.cache.invalidateMessages(conversationId, 'none');
      if (!sub.isCurrent()) return { deferred: true };
      const messages = await host.cache.fetchMessages(conversationId, fallback);
      if (!sub.isCurrent()) return { deferred: true };
      if (Array.isArray(messages)) return { deferred: false, messages };
    } catch (error) {
      if (!sub.isCurrent()) return { deferred: true };
      host.logger.warn('ResumableSSE', 'Could not reconcile terminal messages', {
        conversationId,
        error,
      });
      if (isRefused(error)) break;
    }
    if (!retry || attempt === HISTORY_RETRIES) break;
    // Ignore foreground reconnects while this attachment owns the bounded retry.
    sub.finalReceived = true;
  }
  return { deferred: false };
}

const hasContent = (row: TMessage) =>
  row.text?.length > 0 ||
  row.content?.some((part) => part != null && !isEmptyContentPart(part)) === true;

/** Replies to `sent` that the pane shows and the server has no row for: a write that failed. */
function unsavedReplies(sent: string, shown: TMessage[], history: TMessage[]): TMessage[] {
  const isReply = (row: TMessage) => row.parentMessageId === sent && !row.isCreatedByUser;
  const onPane = new Set(shown.map((row) => row.messageId));
  if (history.some((row) => isReply(row) && !onPane.has(row.messageId))) {
    return [];
  }
  const saved = new Set(history.map((row) => row.messageId));
  return shown.filter((row) => isReply(row) && !saved.has(row.messageId) && hasContent(row));
}

/**
 * Puts the history read after a run onto the pane. A pane on `/c/new` reads the new-chat list,
 * which no history query fills, so the read has to be written there or the reply stays blank.
 * History that lacks the sent message the pane still shows (nothing saved) is left off, and so
 * is the removal of a streamed reply that only its sent message was saved for.
 */
export function showHistory(
  host: ResumableHost,
  sent: string | undefined,
  history: TMessage[],
): void {
  const holds = (rows?: TMessage[] | null) => rows?.some((row) => row.messageId === sent) === true;
  const shown = host.messages.get() ?? [];
  if (!holds(history) && holds(shown)) {
    return;
  }
  const kept = sent ? unsavedReplies(sent, shown, history) : [];
  host.messages.set(kept.length > 0 ? [...history, ...kept] : history);
}
