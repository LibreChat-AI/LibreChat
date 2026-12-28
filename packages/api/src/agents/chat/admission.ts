import { pluginNoteSchema } from 'librechat-data-provider';
import type { PluginNote } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { admitSubmission, filterPluginNotes } from '~/agents/hooks/submission';
import { readChatTurnState, updateChatTurnState } from './state';
import { SubmissionRefusedError } from '~/agents/hooks/refusal';
import { readChatTurnOrigin } from './origin';
import { isAnswerEdit } from '../turn';

interface TurnRequest {
  body?: {
    quotes?: unknown;
    compact?: unknown;
    editedContent?: unknown;
    sendUnchecked?: unknown;
  };
  config?: Pick<AppConfig, 'filters' | 'messageFilter'>;
  user?: { id?: string };
}

/**
 * Lets plugins read the message of a chat turn before anything of the turn is stored, and keeps
 * what they add for the run. Throws `SubmissionRefusedError` when the message may not go on.
 * A message queued earlier was read when it was queued. What the server starts by itself, such as
 * the report of a background task or another try of a schedule, is nobody's message. A turn that
 * changes an answer or shortens the chat brings none: the text beside it is not used.
 */
export async function admitChatTurn(
  req: TurnRequest,
  { text, conversationId }: { text: string; conversationId: string },
): Promise<void> {
  const { quotes, compact, sendUnchecked } = req.body ?? {};
  if (compact === true || isAnswerEdit(req.body)) {
    return;
  }
  const origin = readChatTurnOrigin(req);
  const { delivery, schedule, kind = 'user' } = origin ?? {};
  if (delivery?.agentCompletion != null || schedule?.retryConversationId != null) {
    return;
  }
  if (kind === 'queued' && delivery?.pluginContext !== undefined) {
    const notes = pluginNoteSchema.array().parse(delivery.pluginContext);
    updateChatTurnState(req, { pluginContext: filterPluginNotes(notes, req.config) });
    return;
  }
  const canAsk = kind === 'user';
  const admission = await admitSubmission(
    {
      text,
      quotes,
      canAsk,
      userId: req.user?.id,
      sessionId: conversationId,
      sendUnchecked: canAsk && sendUnchecked === true,
    },
    req.config,
  );
  if (!admission.ok) {
    throw new SubmissionRefusedError(admission.body);
  }
  if (admission.pluginContext?.length) {
    updateChatTurnState(req, { pluginContext: admission.pluginContext });
  }
}

/** What the turn's user message stores of what plugins added to it. */
export function pluginNoteFields(
  req?: object | null,
  turn?: { isEdited?: boolean; isCompaction?: boolean },
): { pluginContext?: PluginNote[] } {
  const { pluginContext } = readChatTurnState(req);
  /* An edited or compaction turn saves no new request of the person's. */
  return pluginContext && !turn?.isEdited && !turn?.isCompaction ? { pluginContext } : {};
}
