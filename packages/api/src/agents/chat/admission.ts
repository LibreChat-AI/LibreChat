import { logger } from '@librechat/data-schemas';
import { pluginNoteSchema } from 'librechat-data-provider';
import type { AppConfig, AllMethods } from '@librechat/data-schemas';
import type { PluginNote } from 'librechat-data-provider';
import { admitSubmission, filterPluginNotes } from '~/agents/hooks/submission';
import { readChatTurnState, updateChatTurnState } from './state';
import { SubmissionRefusedError } from '~/agents/hooks/refusal';
import { startSession } from '~/agents/hooks/start';
import { readChatTurnOrigin } from './origin';
import { isAnswerEdit } from '../turn';

type AdmissionDeps = Pick<AllMethods, 'claimSessionStart' | 'addPluginNotes'>;

interface TurnRequest {
  body?: {
    quotes?: unknown;
    compact?: unknown;
    editedContent?: unknown;
    sendUnchecked?: unknown;
    overrideParentMessageId?: unknown;
  };
  config?: Pick<AppConfig, 'filters' | 'messageFilter'>;
  user?: { id?: string };
}

interface ChatTurn {
  text: string;
  conversationId: string;
  /** Nothing of the chat is stored yet. */
  isNew: boolean;
}

/** An answer that is changed brings no message, so its question keeps what plugins say. */
async function keepNotes(
  req: TurnRequest,
  conversationId: string,
  notes: PluginNote[],
  addPluginNotes: AdmissionDeps['addPluginNotes'],
): Promise<void> {
  const messageId = req.body?.overrideParentMessageId;
  const user = req.user?.id;
  const kept =
    typeof messageId === 'string' &&
    user !== undefined &&
    (await addPluginNotes({ user, conversationId, messageId, notes }));
  if (!kept) {
    logger.warn('[pluginHooks] What plugins said as a chat started has no message to go with');
  }
}

/**
 * Lets plugins read the message of a chat turn before anything of the turn is stored, and keeps
 * what they add for the run. Throws `SubmissionRefusedError` when the message may not go on.
 * A message queued earlier was read when it was queued. What the server starts by itself, such as
 * the report of a background task or another try of a schedule, is nobody's message. A turn that
 * changes an answer or shortens the chat brings none: the text beside it is not used.
 *
 * Plugins hear of a chat that starts here too, before the first request that answers in it.
 */
export async function admitChatTurn(
  req: TurnRequest,
  { text, conversationId, isNew }: ChatTurn,
  { claimSessionStart, addPluginNotes }: AdmissionDeps,
): Promise<void> {
  const { quotes, compact, sendUnchecked } = req.body ?? {};
  if (compact === true) {
    return;
  }
  const userId = req.user?.id;
  const start = () =>
    startSession(
      {
        sessionId: conversationId,
        isDue: async () =>
          isNew || (userId !== undefined && (await claimSessionStart(userId, conversationId))),
      },
      req.config,
    );
  if (isAnswerEdit(req.body)) {
    const notes = await start();
    if (notes.length > 0) {
      await keepNotes(req, conversationId, notes, addPluginNotes);
    }
    return;
  }
  const origin = readChatTurnOrigin(req);
  const { delivery, schedule, kind = 'user' } = origin ?? {};
  if (delivery?.agentCompletion != null || schedule?.retryConversationId != null) {
    return;
  }
  if (kind === 'queued' && delivery?.pluginContext !== undefined) {
    const notes = pluginNoteSchema.array().parse(delivery.pluginContext);
    updateChatTurnState(req, {
      pluginContext: [...(await start()), ...filterPluginNotes(notes, req.config)],
    });
    return;
  }
  const canAsk = kind === 'user';
  const admission = await admitSubmission(
    {
      text,
      quotes,
      canAsk,
      userId,
      sessionId: conversationId,
      sendUnchecked: canAsk && sendUnchecked === true,
    },
    req.config,
  );
  if (!admission.ok) {
    throw new SubmissionRefusedError(admission.body);
  }
  const pluginContext = [...(await start()), ...(admission.pluginContext ?? [])];
  if (pluginContext.length > 0) {
    updateChatTurnState(req, { pluginContext });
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
