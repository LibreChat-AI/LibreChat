import { isFileDeleting, logger } from '@librechat/data-schemas';
import { Constants, pluginNoteSchema } from 'librechat-data-provider';
import type { AppConfig, AllMethods } from '@librechat/data-schemas';
import type { PluginNote } from 'librechat-data-provider';
import type { ImportRetentionDependencies } from '~/conversations/retention';
import type { NotedMessage } from '~/agents/hooks/start';
import { keepStartNotes, startSession, startStored } from '~/agents/hooks/start';
import { admitSubmission, filterPluginNotes } from '~/agents/hooks/submission';
import { AttachmentObjectNotFoundError } from '~/files/encode/utils';
import { readChatTurnState, updateChatTurnState } from './state';
import { resolveHoldExpiredAt } from '~/conversations/retention';
import { SubmissionRefusedError } from '~/agents/hooks/refusal';
import { readChatTurnOrigin } from './origin';
import { isAnswerEdit } from '../turn';

type AdmissionDeps = Pick<AllMethods, 'claimSessionStart' | 'saveStartNotes' | 'addPluginNotes'> &
  Partial<Pick<AllMethods, 'getFiles' | 'holdFiles' | 'getMessages'>> &
  Partial<Pick<ImportRetentionDependencies, 'createChatExpirationDate'>>;

interface TurnRequest {
  body?: {
    files?: unknown;
    quotes?: unknown;
    compact?: unknown;
    editedContent?: unknown;
    sendUnchecked?: unknown;
    isRegenerate?: unknown;
    isContinued?: unknown;
    parentMessageId?: unknown;
    overrideParentMessageId?: unknown;
    overrideUserMessageId?: unknown;
    recoverySteerId?: unknown;
    clientRequestId?: unknown;
  };
  config?: Pick<AppConfig, 'filters' | 'messageFilter'> & {
    interfaceConfig?: AppConfig['interfaceConfig'];
  };
  user?: { id?: string; tenantId?: string };
  resolvedConversation?: { excludedFiles?: readonly string[] } | null;
}

interface ChatTurn {
  text: string;
  conversationId: string;
  /** Nothing of the chat is stored yet. */
  isNew: boolean;
  /** Conversation retention metadata when temporary or under all-data retention. */
  retention?: Parameters<typeof resolveHoldExpiredAt>[0];
}

function sameTenant(actual: unknown, expected: string | undefined): boolean {
  return expected == null ? actual == null : actual === expected;
}

/** Whether this turn writes a new user message with `req.body.files`. */
function writesUserMessage(body: TurnRequest['body']): boolean {
  if (
    !body ||
    body.compact === true ||
    isAnswerEdit(body) ||
    body.isRegenerate === true ||
    body.isContinued === true ||
    body.overrideParentMessageId != null
  ) {
    return false;
  }
  if (typeof body.overrideUserMessageId === 'string' && body.overrideUserMessageId.length > 0) {
    return body.overrideUserMessageId.split(Constants.COMMON_DIVIDER)[1] === '0';
  }
  return true;
}

function isRecoveredSteer(body: TurnRequest['body']): boolean {
  return (
    body?.recoverySteerId != null ||
    (typeof body?.clientRequestId === 'string' &&
      body.clientRequestId.startsWith('steer-recovery:'))
  );
}

function collectTurnFileIds(req: TurnRequest): string[] {
  if (!writesUserMessage(req.body) || !Array.isArray(req.body?.files)) {
    return [];
  }
  const excluded = new Set(req.resolvedConversation?.excludedFiles ?? []);
  return [
    ...new Set(
      req.body.files
        .map((entry) =>
          entry != null && typeof entry === 'object'
            ? (entry as { file_id?: unknown }).file_id
            : undefined,
        )
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && !excluded.has(id)),
    ),
  ];
}

async function findCarriedSiblingFileIds(
  conversationId: string,
  parentMessageId: string,
  userId: string,
  tenantId: string | undefined,
  fileIds: readonly string[],
  getMessages: NonNullable<AdmissionDeps['getMessages']>,
): Promise<Set<string>> {
  const matches = await Promise.all(
    fileIds.map(async (fileId) => {
      const rows = await getMessages(
        {
          conversationId,
          user: userId,
          ...(tenantId != null && { tenantId }),
          parentMessageId,
          isCreatedByUser: true,
          'files.file_id': fileId,
        },
        '_id',
        { limit: 1, sort: false },
      );
      return Array.isArray(rows) && rows.length > 0 ? fileId : null;
    }),
  );
  return new Set(matches.filter((id): id is string => id != null));
}

/** Refreshes retention holds before a turn is admitted or persisted. Best-effort for already-accepted turns. */
async function holdTurnFiles(
  req: TurnRequest,
  retention: ChatTurn['retention'],
  deps: AdmissionDeps,
  bestEffort: boolean,
): Promise<string[]> {
  const fileIds = collectTurnFileIds(req);
  const userId = req.user?.id;
  if (fileIds.length === 0 || !userId || !deps.holdFiles) {
    return fileIds;
  }
  const { createChatExpirationDate } = deps;
  const hold = resolveHoldExpiredAt(
    retention,
    createChatExpirationDate
      ? () => createChatExpirationDate(req.config?.interfaceConfig, true)
      : undefined,
  );
  if (hold.skip === true) {
    return fileIds;
  }
  const scope = { user: userId, tenantId: req.user?.tenantId ?? null };
  try {
    await deps.holdFiles(fileIds, scope, { expiredAt: hold.expiredAt });
  } catch (error) {
    if (!bestEffort) {
      throw error;
    }
    logger.warn('[admitChatTurn] Failed to refresh file hold for accepted turn:', error);
  }
  return fileIds;
}

/** Refuses any existing owned file being deleted that is newly attached on this turn. */
async function rejectDeletingTurnFiles(
  req: TurnRequest,
  { conversationId, isNew }: Pick<ChatTurn, 'conversationId' | 'isNew'>,
  fileIds: readonly string[],
  deps: AdmissionDeps,
): Promise<void> {
  const userId = req.user?.id;
  if (!deps.getFiles || fileIds.length === 0 || !userId) {
    return;
  }
  const tenantId = req.user?.tenantId;
  const docs =
    (await deps.getFiles(
      { file_id: { $in: [...fileIds] }, user: userId, ...(tenantId != null && { tenantId }) },
      null,
      { file_id: 1, tenantId: 1, storageOperations: 1 },
    )) ?? [];
  const deletingIds = [
    ...new Set(
      docs
        .filter((doc) => sameTenant(doc.tenantId, tenantId) && isFileDeleting(doc))
        .map((doc) => doc.file_id),
    ),
  ];
  if (deletingIds.length === 0) {
    return;
  }
  if (!isNew && conversationId && deps.getMessages) {
    const parentMessageId =
      typeof req.body?.parentMessageId === 'string' && req.body.parentMessageId.length > 0
        ? req.body.parentMessageId
        : Constants.NO_PARENT;
    const carried = await findCarriedSiblingFileIds(
      conversationId,
      parentMessageId,
      userId,
      tenantId,
      deletingIds,
      deps.getMessages,
    );
    const unmatched = deletingIds.find((fileId) => !carried.has(fileId));
    if (unmatched == null) {
      return;
    }
    throw new AttachmentObjectNotFoundError(unmatched);
  }
  throw new AttachmentObjectNotFoundError(deletingIds[0]);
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
  { text, conversationId, isNew, retention }: ChatTurn,
  deps: AdmissionDeps,
): Promise<void> {
  if (Array.isArray(req.body?.files)) {
    for (const file of req.body.files) delete file?.pdfGaps;
  }
  const { quotes, compact, sendUnchecked } = req.body ?? {};
  if (compact === true) {
    return;
  }
  const userId = req.user?.id;
  const start = () =>
    startSession(
      {
        sessionId: conversationId,
        ...(isNew || userId === undefined
          ? { isDue: async () => isNew }
          : startStored(deps, userId, conversationId)),
      },
      req.config,
    );
  if (isAnswerEdit(req.body)) {
    const notes = await start();
    if (notes.length > 0) {
      await keepNotes(req, conversationId, notes, deps.addPluginNotes);
    }
    return;
  }
  const origin = readChatTurnOrigin(req);
  const { delivery, schedule, kind = 'user' } = origin ?? {};
  if (delivery?.agentCompletion != null || schedule?.retryConversationId != null) {
    await holdTurnFiles(req, retention, deps, true);
    return;
  }
  if (kind === 'queued' && delivery?.pluginContext !== undefined) {
    await holdTurnFiles(req, retention, deps, true);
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
  const alreadyAccepted = kind === 'queued' || isRecoveredSteer(req.body);
  const fileIds = await holdTurnFiles(req, retention, deps, alreadyAccepted);
  if (!alreadyAccepted) {
    await rejectDeletingTurnFiles(req, { conversationId, isNew }, fileIds, deps);
  }
  const pluginContext = [...(await start()), ...(admission.pluginContext ?? [])];
  if (pluginContext.length > 0) {
    updateChatTurnState(req, { pluginContext });
  }
}

/** What the turn's user message stores of what plugins added to it, and as the chat started. */
export async function pluginNoteFields(
  req?: (object & Pick<TurnRequest, 'config'>) | null,
  turn?: { isEdited?: boolean; isCompaction?: boolean },
  branch?: {
    history: readonly NotedMessage[];
    findStartNotes: () => Promise<PluginNote[]>;
  },
): Promise<{ pluginContext?: PluginNote[] }> {
  /* An edited or compaction turn saves no new request of the person's. */
  if (turn?.isEdited || turn?.isCompaction) {
    return {};
  }
  const { pluginContext } = readChatTurnState(req);
  if (!branch) {
    return pluginContext ? { pluginContext } : {};
  }
  const { history, findStartNotes } = branch;
  const notes = await keepStartNotes(pluginContext ?? [], history, findStartNotes, req?.config);
  return notes.length > 0 || pluginContext ? { pluginContext: notes } : {};
}
