import { logger } from '@librechat/data-schemas';
import type { TEditArtifactRequest, MessageFilterPiiConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { applyForcedRetention, ForcedRetentionStore } from '../conversations/retention';
import type { assertStoredMessageMutationAllowed } from '../protection/messageMutations';
import type { mergeUserSubmittedPaths } from '../agents/hitl/protection';
import type { findAllArtifacts, replaceArtifactContent } from './update';
import type { withMessageToolCallPreviews } from '../messages/previews';
import type { isContentFilterError } from '../middleware/contentFilter';
import { messageFilterErrorBody } from '../middleware/contentFilter';
import { sendHistoryReadError } from '../messages/history';
import { unescapeLaTeX } from '../utils/latex';

type EditRequest = Request<{ messageId: string }, unknown, TEditArtifactRequest> & {
  user: { id: string };
  config?: AppConfig;
};

interface StoredArtifactMessage {
  conversationId: string;
  text?: string;
  content?: { type?: string; text?: string }[];
  attachments?: unknown[];
  artifactRevisions?: Record<string, number>;
  userSubmittedPaths?: string[];
  playgroundOrigin?: boolean;
  __v?: number;
  isTemporary?: boolean;
  expiredAt?: Date;
}

type EditContext = {
  userId: string;
  isTemporary?: boolean;
  expiredAt?: Date;
  interfaceConfig?: AppConfig['interfaceConfig'];
};

interface EditDependencies {
  getLegacyPii?: (req: EditRequest) => MessageFilterPiiConfig | undefined;
  getMessage: (filter: {
    user: string;
    messageId: string;
  }) => Promise<StoredArtifactMessage | null>;
  saveMessage: (
    context: EditContext,
    message: Pick<
      StoredArtifactMessage,
      'conversationId' | 'text' | 'content' | 'userSubmittedPaths'
    > & {
      user: string;
      messageId: string;
    },
    metadata: {
      context: string;
      artifactEdit: { index: number; revision: number; version: number | null };
    },
  ) => Promise<StoredArtifactMessage | null>;
  rejectSubagentThreadWrite: (
    req: EditRequest,
    res: Response,
    conversationId: string,
  ) => Promise<boolean>;
  findAllArtifacts: typeof findAllArtifacts;
  replaceArtifactContent: typeof replaceArtifactContent;
  assertStoredMessageMutationAllowed: typeof assertStoredMessageMutationAllowed;
  mergeUserSubmittedPaths: typeof mergeUserSubmittedPaths;
  applyForcedRetention: typeof applyForcedRetention;
  retentionStore: ForcedRetentionStore;
  withMessageToolCallPreviews: typeof withMessageToolCallPreviews;
  isContentFilterError: typeof isContentFilterError;
}

export async function handleArtifactEdit(
  req: EditRequest,
  res: Response,
  deps: EditDependencies,
): Promise<void> {
  try {
    const { index, original, updated, revision } = req.body;
    const { messageId } = req.params;
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      typeof original !== 'string' ||
      typeof updated !== 'string' ||
      (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0))
    ) {
      res.status(400).json({ error: 'Invalid request parameters' });
      return;
    }
    const replacement = unescapeLaTeX(updated) ?? updated;
    const legacyPii = deps.getLegacyPii?.(req);
    if (legacyPii) {
      deps.assertStoredMessageMutationAllowed(undefined, { updated, text: replacement }, legacyPii);
    }
    deps.assertStoredMessageMutationAllowed(req.config?.filters, { original, updated });
    const user = req.user.id;
    const message = await deps.getMessage({ user, messageId });
    if (!message) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    const { conversationId } = message;
    if (await deps.rejectSubagentThreadWrite(req, res, conversationId)) {
      return;
    }
    const artifact = deps.findAllArtifacts(message)[index];
    if (!artifact) {
      res.status(400).json({ error: 'Artifact index out of bounds' });
      return;
    }
    const current = message.artifactRevisions?.[index] ?? 0;
    if (revision !== undefined && current !== revision) {
      res.status(409).json({ error: 'artifact_revision_conflict' });
      return;
    }
    const part = artifact.partIndex == null ? undefined : message.content?.[artifact.partIndex];
    const target = artifact.source === 'text' ? message : part;
    const text =
      target?.text == null
        ? null
        : deps.replaceArtifactContent(
            target.text,
            artifact,
            unescapeLaTeX(original) ?? original,
            replacement,
          );
    if (!target || !text) {
      res.status(400).json({ error: 'Original content not found in target artifact' });
      return;
    }
    target.text = text;
    const inPart = artifact.source === 'content';
    deps.assertStoredMessageMutationAllowed(
      req.config?.filters,
      inPart ? { content: [{ text }] } : { text },
    );
    const ctx = {
      userId: user,
      isTemporary: message.isTemporary,
      expiredAt: message.expiredAt,
      interfaceConfig: req.config?.interfaceConfig,
    };
    const saved = await deps.saveMessage(
      ctx,
      {
        messageId,
        user,
        conversationId,
        text: message.text,
        content: message.content,
        userSubmittedPaths: deps.mergeUserSubmittedPaths(message.userSubmittedPaths, [
          inPart ? `/content/${artifact.partIndex}/text` : '/text',
        ]),
      },
      {
        context: 'POST /api/messages/artifact/:messageId',
        artifactEdit: { index, revision: current, version: message.__v ?? null },
      },
    );
    if (!saved) {
      res.status(409).json({ error: 'artifact_revision_conflict' });
      return;
    }
    await deps.applyForcedRetention(deps.retentionStore, { ctx, conversationId, messageId });
    res.status(200).json(
      deps.withMessageToolCallPreviews(
        req,
        {
          conversationId: saved.conversationId,
          content: saved.content,
          text: saved.text,
          artifactRevisions: saved.artifactRevisions,
        },
        message.attachments,
      ),
    );
  } catch (error) {
    if (deps.isContentFilterError(error)) {
      res.status(error.statusCode).json(messageFilterErrorBody(error));
      return;
    }
    sendHistoryReadError(res, error, logger, 'Error editing artifact:');
  }
}
