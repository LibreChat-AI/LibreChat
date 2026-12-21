import {
  logger,
  projectChatRoot,
  isValidObjectIdString,
  parseProjectChatCursor,
  createChatExpirationDate,
} from '@librechat/data-schemas';
import type {
  AppConfig,
  ChatProjectViewer,
  ProjectChat,
  ProjectChatMethods,
  ShareProjectChatErrorCode,
  SharedForkSnapshot,
  ShareMethods,
  GetSharedMessagesOptions,
  SharedMessagesPreflight,
  SharedLinkContentPreflight,
} from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { LiveFile, GetLiveFiles } from '~/shared-links/files';
import type { MessagesResult } from '~/messages/previews';
import type { ProjectAccessDeps } from './access';
import type { ServeFile } from '~/files/serve';
import { isFileSnapshotEnabled, isFileSnapshotKillSwitchActive } from '~/shared-links/config';
import { getSharedLinkExpiration, isActiveExpirationDate } from '~/files/retention';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { createShareContentPreflight } from '~/shared-links/protection';
import { prepareResultToolCallPreviews } from '~/messages/previews';
import { isConversationImportError } from '~/conversations/import';
import { isContentFilterError } from '~/middleware/contentFilter';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { getMessageFilterPii } from '~/agents/policy';
import { getSafeErrorMetadata } from '~/utils/errors';
import { normalizeLimit, queryString } from '~/utils';
import { isCurrentFile } from '~/shared-links/files';
import { checkProjectAccess } from './access';

const NOT_FOUND = 'Shared chat not found';
const FILE_NOT_FOUND = 'File not found in shared chat';

const SHARE_STATUS: Record<ShareProjectChatErrorCode, number> = {
  not_found: 404,
  temporary: 400,
  empty: 400,
  target_not_found: 400,
  changing: 409,
};

/** A preview that takes longer never finishes; links settle it after the same time. */
const PREVIEW_TIMEOUT_MS = 2 * 60 * 1000;

interface ProjectChatRequest extends Request {
  user?: { id: string; role?: string; tenantId?: string; idOnTheSource?: string | null };
  config?: AppConfig;
}

type ContinuedChat = MessagesResult & { conversation?: unknown };

/** What the copy of a shared chat is made from, as the fork of a link does it. */
export interface ContinueProjectChatInput {
  shareId: string;
  projectId: string;
  requestUserId: string;
  userRole?: string | null;
  idOnTheSource?: string | null;
  userTenantId?: string;
  targetMessageIndex?: number;
  shareRevision?: string;
  snapshotFiles: boolean;
  sharedContentPreflight?: SharedMessagesPreflight;
  loadSnapshot: (options?: GetSharedMessagesOptions) => Promise<SharedForkSnapshot | null>;
}

export type ProjectChatHandlerDeps = ProjectChatMethods &
  Pick<ShareMethods, 'getProjectChatSnapshot' | 'findShareConversationRetention'> &
  ProjectAccessDeps & {
    getFiles: GetLiveFiles & NonNullable<PublishOptions['getFiles']>;
    getUserNames: (ids: string[]) => Promise<Map<string, string>>;
    getAppConfig: Parameters<typeof prepareResultToolCallPreviews>[1]['getAppConfig'];
    continueChat: (input: ContinueProjectChatInput) => Promise<ContinuedChat | null>;
    serveFile: ServeFile;
  };

type PublishOptions = NonNullable<Parameters<typeof createShareContentPreflight>[1]>;
type Handler = (req: ProjectChatRequest, res: Response) => Promise<Response | void>;

export interface ProjectChatHandlers {
  getStatus: Handler;
  listChats: Handler;
  shareChat: Handler;
  openChat: Handler;
  stopChat: Handler;
  continueChat: Handler;
  openFile: Handler;
  downloadFile: Handler;
  previewFile: Handler;
}

const getViewer = ({ user }: ProjectChatRequest): ChatProjectViewer => ({
  id: user?.id ?? '',
  role: user?.role,
  tenantId: user?.tenantId,
  idOnTheSource: user?.idOnTheSource,
});

/** What is stored has no type of its own; the policy reads whatever is in it. */
const toInspectable = (items?: unknown[]) =>
  items?.map((item) =>
    typeof item === 'object'
      ? item && Object.fromEntries(Object.entries(item))
      : { type: 'text', text: String(item) },
  );

function toInspected<T extends Partial<Record<'content' | 'files' | 'attachments', unknown[]>>>({
  content,
  files,
  attachments,
  ...message
}: T) {
  return {
    ...message,
    content: toInspectable(content),
    files: toInspectable(files),
    attachments: toInspectable(attachments),
  };
}

/** For the author: everything but their own id. */
const toOwn = ({ author: _author, ...chat }: ProjectChat) => chat;

const hasFileFailed = ({ status, updatedAt }: LiveFile): boolean =>
  status === 'pending' &&
  updatedAt instanceof Date &&
  Date.now() - updatedAt.getTime() > PREVIEW_TIMEOUT_MS;

/**
 * Chats shared with a chat project. Whoever may open the project may read them; that is asked on
 * every request, and a chat that is not there answers like one that never was.
 */
export function createProjectChatHandlers(deps: ProjectChatHandlerDeps): ProjectChatHandlers {
  const fail = (res: Response, error: unknown, doing: string): Response | void => {
    if (isContentFilterError(error) || isConversationImportError(error)) {
      return res.status(error.statusCode).json(error.body);
    }
    logger.error(`[projects] Error ${doing}`, getSafeErrorMetadata(error));
    if (res.headersSent) {
      res.destroy();
      return;
    }
    for (const header of ['ETag', 'Content-Type', 'Content-Disposition']) {
      res.removeHeader(header);
    }
    return res.status(500).json({ error: `Error ${doing}` });
  };

  const notFound = (res: Response, error = NOT_FOUND): Response => res.status(404).json({ error });

  async function namesOf(ids: string[]): Promise<Map<string, string>> {
    try {
      return await deps.getUserNames([...new Set(ids)]);
    } catch (error) {
      logger.warn('[projects] Names not available', getSafeErrorMetadata(error));
      return new Map();
    }
  }

  /** Reads what is asked for beside the access check, and gives it out only after that. */
  async function readable<T>(
    req: ProjectChatRequest,
    load: (projectId: string, chatId: string) => Promise<T | null>,
  ): Promise<T | null> {
    const { projectId, chatId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return null;
    }
    const [access, value] = await Promise.all([
      checkProjectAccess(getViewer(req), projectId, 'content', deps),
      load(projectId, chatId),
    ]);
    return access.ok ? value : null;
  }

  const readPolicy = (req: ProjectChatRequest): SharedMessagesPreflight | undefined => {
    const inspect = createShareContentPreflight(req.config?.filters, {
      onTraversalFailure: reportLocatorTraversalFailure,
      sharedFileMetadata: true,
      legacyPii: getMessageFilterPii(req.config),
    });
    const root = projectChatRoot(req.params.projectId, req.params.chatId);
    return (
      inspect &&
      (({ messages, ...input }, context) =>
        inspect({ ...input, root, messages: messages.map(toInspected) }, context))
    );
  };

  const publishPolicy = (
    req: ProjectChatRequest,
    files: boolean,
  ): SharedLinkContentPreflight | undefined => {
    const inspect = createShareContentPreflight(req.config?.filters, {
      user: req.user,
      getFiles: deps.getFiles,
      snapshotFiles: files,
      sharedFileMetadata: true,
      sharedFileMetadataFiles: false,
      legacyPii: getMessageFilterPii(req.config),
      onTraversalFailure: reportLocatorTraversalFailure,
    });
    return (
      inspect && (({ title, messages }) => inspect({ title, messages: messages.map(toInspected) }))
    );
  };

  const getStatus: Handler = async (req, res) => {
    try {
      const status = await deps.getProjectChatStatus(
        getViewer(req).id,
        req.params.conversationId,
        queryString(req.query.targetMessageId),
      );
      if (!status) {
        return notFound(res);
      }
      const { shared, ...rest } = status;
      return res.status(200).json({
        ...rest,
        canIncludeFiles: isFileSnapshotEnabled(req.config),
        shared: shared && { ...toOwn(shared), newer: shared.newer },
      });
    } catch (error) {
      return fail(res, error, 'reading the sharing of a chat');
    }
  };

  const listChats: Handler = async (req, res) => {
    const { projectId } = req.params;
    const value = queryString(req.query.cursor);
    const cursor = value ? parseProjectChatCursor(value) : undefined;
    if (cursor === null) {
      return res.status(400).json({ error: 'Invalid cursor' });
    }
    try {
      const page = await readable(req, () =>
        deps.listProjectChats(projectId, { limit: normalizeLimit(req.query.limit), cursor }),
      );
      if (!page) {
        return notFound(res, 'Project not found');
      }
      const names = await namesOf(page.chats.map((chat) => chat.author));
      return res.status(200).json({
        nextCursor: page.nextCursor,
        chats: page.chats.map(({ chatId, title, author, createdAt, updatedAt }) => ({
          chatId,
          title,
          createdAt,
          updatedAt,
          author: names.get(author) ?? '',
          mine: author === getViewer(req).id,
        })),
      });
    } catch (error) {
      return fail(res, error, 'listing shared chats');
    }
  };

  const shareChat: Handler = async (req, res) => {
    const { projectId } = req.params;
    const { conversationId, targetMessageId, files } = req.body ?? {};
    if (typeof conversationId !== 'string' || !conversationId) {
      return res.status(400).json({ error: 'conversationId is required' });
    }
    if (
      targetMessageId !== undefined &&
      (typeof targetMessageId !== 'string' || !targetMessageId.trim())
    ) {
      return res.status(400).json({ error: 'targetMessageId must be a non-empty string' });
    }
    if (files !== undefined && typeof files !== 'boolean') {
      return res.status(400).json({ error: 'files must be a boolean' });
    }
    const viewer = getViewer(req);
    try {
      const [access, expiredAt] = await Promise.all([
        isValidObjectIdString(projectId)
          ? checkProjectAccess(viewer, projectId, 'content', deps)
          : null,
        getSharedLinkExpiration(
          { req, conversationId },
          {
            logger,
            getConvo: deps.findShareConversationRetention,
            createExpirationDate: createChatExpirationDate,
          },
        ),
      ]);
      if (
        !access?.ok ||
        expiredAt === undefined ||
        (expiredAt !== null && !isActiveExpirationDate(expiredAt))
      ) {
        return res.status(404).json({ error: 'Chat not found in project', code: 'not_found' });
      }
      const withFiles = isFileSnapshotEnabled(req.config) && files !== false;
      const result = await deps.shareProjectChat({
        projectId,
        conversationId,
        targetMessageId,
        expiredAt,
        author: viewer.id,
        files: withFiles,
        preflight: publishPolicy(req, withFiles),
      });
      if (!result.ok) {
        const { code } = result.error;
        return res.status(SHARE_STATUS[code]).json({ error: 'Chat not shared', code });
      }
      return res.status(200).json(toOwn(result.value));
    } catch (error) {
      return fail(res, error, 'sharing a chat');
    }
  };

  const openChat: Handler = async (req, res) => {
    try {
      const chat = await readable(req, deps.getProjectChat);
      if (!chat) {
        return notFound(res);
      }
      const [snapshot, names] = await Promise.all([
        deps.getProjectChatSnapshot(chat.projectId, chat.chatId, {
          snapshotFiles: !isFileSnapshotKillSwitchActive(),
          preflight: readPolicy(req),
        }),
        namesOf([chat.author]),
      ]);
      if (!snapshot) {
        return notFound(res);
      }
      res.set('Cache-Control', 'private, no-store');
      return res.status(200).json({
        ...snapshot.share,
        author: names.get(chat.author) ?? '',
        mine: chat.author === getViewer(req).id,
      });
    } catch (error) {
      return fail(res, error, 'opening a shared chat');
    }
  };

  /** Its author, also after losing the project, or the project's owner. */
  const stopChat: Handler = async (req, res) => {
    const { projectId, chatId } = req.params;
    const viewer = getViewer(req);
    try {
      if (!isValidObjectIdString(projectId)) {
        return notFound(res);
      }
      if (await deps.stopProjectChat(projectId, chatId, viewer.id)) {
        return res.status(200).json({ chatId });
      }
      const access = await checkProjectAccess(viewer, projectId, 'content', deps);
      if (!access.ok) {
        return notFound(res);
      }
      if (access.owner) {
        return (await deps.stopProjectChat(projectId, chatId))
          ? res.status(200).json({ chatId })
          : notFound(res);
      }
      return (await deps.getProjectChat(projectId, chatId))
        ? res.status(403).json({ error: 'Only its author or the project owner can stop sharing' })
        : notFound(res);
    } catch (error) {
      return fail(res, error, 'stopping a shared chat');
    }
  };

  const continueChat: Handler = async (req, res) => {
    const { targetMessageIndex, shareRevision } = req.body ?? {};
    try {
      const chat = await readable(req, deps.getProjectChat);
      if (!chat || !req.user) {
        return notFound(res);
      }
      const preview = prepareResultToolCallPreviews(req, { getAppConfig: deps.getAppConfig });
      const result = await deps.continueChat({
        shareId: chat.chatId,
        projectId: chat.projectId,
        requestUserId: req.user.id,
        userRole: req.user.role,
        idOnTheSource: req.user.idOnTheSource,
        userTenantId: req.user.tenantId,
        targetMessageIndex,
        shareRevision,
        snapshotFiles: !isFileSnapshotKillSwitchActive(),
        sharedContentPreflight: readPolicy(req),
        loadSnapshot: (options) =>
          deps.getProjectChatSnapshot(chat.projectId, chat.chatId, options),
      });
      return result ? res.status(201).json(await preview(result)) : notFound(res);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'SHARE_REVISION_MISMATCH') {
        return res.status(409).json({ error: 'The shared chat was updated', code: 'changing' });
      }
      return fail(res, error, 'continuing a shared chat');
    }
  };

  async function readFile(req: ProjectChatRequest) {
    if (isFileSnapshotKillSwitchActive()) {
      return null;
    }
    const found = await readable(req, (projectId, chatId) =>
      deps.getProjectChatFile(projectId, chatId, req.params.fileId),
    );
    if (!found) {
      return null;
    }
    const [live] =
      (await deps.getFiles({ file_id: found.file.file_id, user: found.author }, null, {})) ?? [];
    if (!live || !isCurrentFile(found.file, live)) {
      return null;
    }
    assertModelBoundContent({
      files: [live],
      filters: req.config?.filters,
      onTraversalFailure: reportLocatorTraversalFailure,
    });
    return { file: found.file, live };
  }

  const serve =
    (disposition: 'inline' | 'attachment'): Handler =>
    async (req, res) => {
      try {
        const found = await readFile(req);
        if (!found) {
          return notFound(res, FILE_NOT_FOUND);
        }
        const { file, live } = found;
        return await deps.serveFile(
          req,
          res,
          { ...file, filename: file.filename ?? file.file_id, filepath: file.filepath ?? '' },
          { disposition, text: live.text },
        );
      } catch (error) {
        return fail(res, error, 'opening a file of a shared chat');
      }
    };

  const previewFile: Handler = async (req, res) => {
    try {
      const found = await readFile(req);
      if (!found) {
        return notFound(res, FILE_NOT_FOUND);
      }
      const { live } = found;
      const failed = live.status === 'failed' || hasFileFailed(live);
      const status = failed ? 'failed' : (live.status ?? 'ready');
      res.set('Cache-Control', 'private, no-store');
      return res.status(200).json({
        file_id: found.file.file_id,
        status,
        ...(status === 'ready' &&
          live.text != null && { text: live.text, textFormat: live.textFormat ?? null }),
        ...(failed && { previewError: live.previewError ?? 'orphaned' }),
      });
    } catch (error) {
      return fail(res, error, 'previewing a file of a shared chat');
    }
  };

  return {
    getStatus,
    listChats,
    shareChat,
    openChat,
    stopChat,
    continueChat,
    openFile: serve('inline'),
    downloadFile: serve('attachment'),
    previewFile,
  };
}
