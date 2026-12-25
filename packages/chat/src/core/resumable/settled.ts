import type { TConversation } from 'librechat-data-provider';
import type { StartGenerationResult } from './start';
import type { MountContext } from './host';
import {
  hasConcreteConversationId,
  isInitialNewConversation,
  keepLocalCodeApprovalMode,
} from './messages';
import { toStartGenerationError } from './start';
import { showHistory } from './history';

/**
 * The server reports the turn already settled (a duplicate start of a finished generation).
 * Adopts the persisted conversation, refreshes history, and ends the run without attaching.
 */
export async function settleStart(
  mount: MountContext,
  startResult: Extract<StartGenerationResult, { status: 'settled' }>,
): Promise<void> {
  const { run, host, submission, isCurrent } = mount;
  const settledConversationId = startResult.conversationId;
  const startedAsNewConvo = isInitialNewConversation(submission);
  let persistedConversation: TConversation | undefined;
  let conversationLookup: 'found' | 'not_found' | 'inconclusive' = 'inconclusive';
  try {
    persistedConversation = await host.cache.fetchConversation(
      settledConversationId,
      startedAsNewConvo ? submission : undefined,
    );
    if (!isCurrent()) {
      return;
    }
    conversationLookup = 'found';
  } catch (error) {
    if (!isCurrent()) {
      return;
    }
    conversationLookup =
      toStartGenerationError(error)?.response?.status === 404 ? 'not_found' : 'inconclusive';
    host.logger.warn('ResumableSSE', 'Could not load settled generation conversation', {
      conversationId: settledConversationId,
      conversationLookup,
      error,
    });
  }

  const ownsPane = () => host.pane.ownsSubmission?.(submission) !== false;
  if (persistedConversation != null) {
    const conversationRecord = startedAsNewConvo
      ? persistedConversation
      : keepLocalCodeApprovalMode(
          persistedConversation,
          host.cache.getConversation(settledConversationId),
          settledConversationId,
        );
    host.cache.setConversation(settledConversationId, conversationRecord);
    host.cache.upsertConversation(conversationRecord);
    if (!startedAsNewConvo || ownsPane()) {
      host.pane.setConversation?.((current) => {
        if (!startedAsNewConvo) {
          return keepLocalCodeApprovalMode(persistedConversation, current, settledConversationId);
        }
        const id = current?.conversationId;
        if (hasConcreteConversationId(id) && id !== settledConversationId) return current;
        return conversationRecord;
      });
    }
    if (startedAsNewConvo && ownsPane()) {
      host.pane.replaceNewConversationUrl(settledConversationId);
    }
  }

  try {
    await host.cache.invalidateMessages(settledConversationId, 'all');
    if (!isCurrent()) {
      return;
    }
    /** A new chat's record was read just above and has no query to refetch. */
    if (!startedAsNewConvo) {
      await host.cache.refreshConversation(settledConversationId);
      if (!isCurrent()) {
        return;
      }
    }
    await host.cache.refreshConversationLists();
    if (!isCurrent()) {
      return;
    }
    await host.cache.refreshPinnedConversations();
    if (!isCurrent()) {
      return;
    }
    if (startedAsNewConvo) host.cache.refreshDraftApproval?.(settledConversationId);
  } catch (error) {
    if (!isCurrent()) {
      return;
    }
    host.logger.warn('ResumableSSE', 'Could not refresh settled generation history', {
      conversationId: settledConversationId,
      error,
    });
  }

  if (conversationLookup !== 'not_found') {
    try {
      const history = await host.cache.fetchMessages(settledConversationId, true);
      if (!isCurrent()) {
        return;
      }
      if (ownsPane() && Array.isArray(history)) {
        showHistory(host, submission.userMessage.messageId, history);
      }
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      host.logger.warn('ResumableSSE', 'Could not read settled generation history', {
        conversationId: settledConversationId,
        error,
      });
    }
  }

  const stillOwnsPane = !startedAsNewConvo || ownsPane();
  if (conversationLookup === 'not_found' && startedAsNewConvo) {
    /** A failed/early-aborted first turn can settle without ever
     * creating a conversation. Never mint A's optimistic rows here:
     * prune any partial cache and return to `/c/new` instead of
     * leaving a phantom chat/URL. */
    host.cache.removeConversation(settledConversationId);
    host.cache.removeConversationQueries(settledConversationId);
    if (stillOwnsPane) host.pane.startNewConversation?.();
  }
  if (!stillOwnsPane) return;
  if (conversationLookup === 'inconclusive') {
    /** A network/5xx lookup cannot prove the conversation is absent.
     * Preserve its optimistic/cache state for a later refetch and do
     * not navigate or mint a fresh `/c/new` conversation. */
    host.pane.clearDrainAfterAbort(settledConversationId, submission.expectedPredecessorCreatedAt);
  }
  host.events.clearStepMaps();
  host.pane.setIsSubmitting(false);
  host.pane.setShowStopButton(false);
  host.pane.publishRunEnd({
    conversationId: settledConversationId,
    outcome: conversationLookup === 'inconclusive' ? 'error' : 'aborted',
    startedAsNewConvo,
    endedAt: run.scheduler.now(),
  });
  host.pane.setSubmission(null);
}
