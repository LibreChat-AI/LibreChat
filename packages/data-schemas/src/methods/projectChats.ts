import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import { resolveDisplayToolCall } from 'librechat-data-provider';
import type { QueryFilter, Model } from 'mongoose';
import type { SharedLinkContentPreflight } from './share';
import type * as t from '~/types';
import { advanceTargetToBranchTail, buildFileSnapshots, getMessagesUpToTarget } from './share';
import { activeExpirationFilter } from '~/utils/retention';
import { isValidObjectIdString } from '~/utils/objectId';
import { holdFiles, holdScope } from './fileHolds';
import { projectChatId } from './projectChatRows';

/** A chat that is shared with a chat project, without its messages. */
export interface ProjectChat {
  chatId: string;
  projectId: string;
  author: string;
  title: string;
  files: boolean;
  createdAt?: Date;
  updatedAt?: Date;
  /** The author lost access to the project: it can be stopped and not updated. */
  detached: boolean;
}

export interface ShareProjectChatInput {
  author: string;
  projectId: string;
  conversationId: string;
  /** The end of the branch on the author's screen. Without it, the shared branch to its end. */
  targetMessageId?: string;
  /** Whether the files of the chat go along. */
  files: boolean;
  /** When the chat ends; `null` when it does not. */
  expiredAt?: Date | null;
  preflight?: SharedLinkContentPreflight;
}

export type ShareProjectChatErrorCode =
  /** No such chat of the author in this project. */
  'not_found' | 'temporary' | 'empty' | 'target_not_found' | 'changing';

export type ShareProjectChatResult =
  | { ok: true; value: ProjectChat }
  | { ok: false; error: { code: ShareProjectChatErrorCode } };

/** What its author sees before and after sharing a chat. */
export interface ProjectChatStatus {
  projectId: string | null;
  temporary: boolean;
  /** What sharing or updating now would show. */
  messages: number;
  files: number;
  /** Names of the tools whose calls and results go along. */
  tools: string[];
  shared: (ProjectChat & { newer: number }) | null;
}

export interface ProjectChatFile {
  file: t.SharedFileSnapshot;
  author: string;
}

export interface ProjectChatCursor {
  createdAt: Date;
  id: string;
}

export interface ProjectChatMethods {
  shareProjectChat: (input: ShareProjectChatInput) => Promise<ShareProjectChatResult>;
  getProjectChatStatus: (
    author: string,
    conversationId: string,
    targetMessageId?: string,
  ) => Promise<ProjectChatStatus | null>;
  getProjectChat: (projectId: string, chatId: string) => Promise<ProjectChat | null>;
  listProjectChats: (
    projectId: string,
    options: { limit: number; cursor?: ProjectChatCursor },
  ) => Promise<{ chats: ProjectChat[]; nextCursor: string | null }>;
  getProjectChatFile: (
    projectId: string,
    chatId: string,
    fileId: string,
  ) => Promise<ProjectChatFile | null>;
  /** With `author`, only a chat of theirs. */
  stopProjectChat: (projectId: string, chatId: string, author?: string) => Promise<boolean>;
}

type Row = Pick<
  t.ISharedLink,
  | 'projectId'
  | 'author'
  | 'conversationId'
  | 'title'
  | 'snapshotFiles'
  | 'detached'
  | 'createdAt'
  | 'updatedAt'
> & { _id: Types.ObjectId };
type Chat = Pick<t.IConversation, 'conversationId' | 'chatProjectId'> & { user?: string };

const ROW = 'projectId author conversationId title snapshotFiles detached createdAt updatedAt';
/** Only what `getProjectChatStatus` counts; a chat can be long. */
const COUNTED =
  'messageId parentMessageId createdAt files attachments content.type content.files content.tool_call.name content.tool_call.dispatched.name';

const toProjectChat = (row: Row): ProjectChat => ({
  chatId: row._id.toString(),
  projectId: row.projectId ?? '',
  author: row.author ?? '',
  title: row.title ?? '',
  files: row.snapshotFiles !== false,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  detached: row.detached === true,
});

/**
 * The row alone opens nothing. A server from before this feature deletes or moves a chat without
 * removing the row, so each read asks the chat as well.
 */
const isShared = (row: Pick<Row, 'projectId' | 'detached'>, chat?: Chat | null): boolean =>
  chat != null &&
  (chat.chatProjectId === row.projectId || (row.detached === true && !chat.chatProjectId));

function toolNames(messages: readonly t.IMessage[]): string[] {
  const names = new Set<string>();
  for (const { content } of messages) {
    for (const part of content ?? []) {
      const call =
        part != null && typeof part === 'object' && 'tool_call' in part ? part.tool_call : null;
      const name =
        call != null && typeof call === 'object' && 'name' in call
          ? resolveDisplayToolCall(call as { name?: string }).name
          : null;
      if (typeof name === 'string' && name) {
        names.add(name);
      }
    }
  }
  return [...names];
}

/** The messages that go along, or `null` when the named one is gone. */
function selectMessages(
  messages: t.IMessage[],
  named?: string,
  previous?: string,
): { messages: t.IMessage[]; target?: string } | null {
  const has = (id?: string) => id != null && messages.some((message) => message.messageId === id);
  if (named && !has(named)) {
    return null;
  }
  const target =
    named ??
    (previous && has(previous) ? advanceTargetToBranchTail(messages, previous) : undefined);
  return { messages: target ? getMessagesUpToTarget(messages, target) : messages, target };
}

export function parseProjectChatCursor(value: string): ProjectChatCursor | null {
  const [time, id] = value.split('_');
  const createdAt = new Date(Number(time));
  return time && isValidObjectIdString(id) && !Number.isNaN(createdAt.getTime())
    ? { createdAt, id }
    : null;
}

export function createProjectChatMethods(mongoose: typeof import('mongoose')): ProjectChatMethods {
  const links = () => mongoose.models.SharedLink as Model<t.ISharedLink>;
  const conversations = () => mongoose.models.Conversation as Model<t.IConversation>;
  const stored = () => mongoose.models.Message as Model<t.IMessage>;

  const chatOf = (row: Pick<Row, 'author' | 'conversationId'>) =>
    conversations()
      .findOne({
        user: row.author,
        conversationId: row.conversationId,
        ...activeExpirationFilter<t.IConversation>(),
      })
      .select('conversationId user chatProjectId')
      .lean<Chat>();

  const rowFilter = (projectId: string, chatId: string): QueryFilter<t.ISharedLink> => ({
    _id: chatId,
    projectId,
    ...activeExpirationFilter<t.ISharedLink>(),
  });

  /** The state an edit of the chat's history leaves behind. */
  const readHistory = (author: string, conversationId: string) =>
    conversations()
      .findOne({
        user: author,
        conversationId,
        ...activeExpirationFilter<t.IConversation>(),
      })
      .select(
        'title spec chatProjectId isTemporary messageHistoryRevision +messageDeletionInProgress +playgroundPublication +playgroundSequence',
      )
      .lean<t.IConversation>();

  /**
   * A message deleted while its chat was being shared can have been written back. Takes it out
   * again, and nothing else, because another request can have shared another branch since. One
   * whose deletion starts later is taken out by that deletion.
   */
  async function dropDeleted(
    { author, conversationId }: ShareProjectChatInput,
    _id: string,
    messages: t.IMessage[],
    deleting?: string,
  ): Promise<Row | null> {
    const ids = messages.map((message) => message._id);
    const left = await stored().distinct('_id', {
      user: author,
      conversationId,
      _id: { $in: ids },
      ...(deleting && { messageId: { $ne: deleting } }),
    });
    const kept = new Set(left.map(String));
    const gone = ids.filter((id) => !kept.has(String(id)));
    if (gone.length === 0) {
      return null;
    }
    return links()
      .findOneAndUpdate(
        { _id, messages: { $in: gone } },
        { $pull: { messages: { $in: gone } }, $inc: { __v: 1 } },
        { returnDocument: 'after' },
      )
      .select(ROW)
      .lean<Row>();
  }

  async function shareProjectChat(input: ShareProjectChatInput): Promise<ShareProjectChatResult> {
    const { author, projectId, conversationId, files } = input;
    const fail = (code: ShareProjectChatErrorCode): ShareProjectChatResult => ({
      ok: false,
      error: { code },
    });
    const _id = projectChatId(author, conversationId);
    const [chat, previous] = await Promise.all([
      readHistory(author, conversationId),
      links().findById(_id).select('projectId targetMessageId').lean<t.ISharedLink>(),
    ]);
    if (chat?.chatProjectId !== projectId) {
      return fail('not_found');
    }
    if (chat.isTemporary) {
      return fail('temporary');
    }
    const all = await stored()
      .find({ user: author, conversationId })
      .select('+privateTextTokens')
      .sort({ createdAt: 1 })
      .lean<t.IMessage[]>();
    const chosen = selectMessages(all, input.targetMessageId, previous?.targetMessageId);
    if (!chosen) {
      return fail('target_not_found');
    }
    if (chosen.messages.length === 0) {
      return fail('empty');
    }
    const title = chat.title || 'Untitled';
    await input.preflight?.({ title, messages: chosen.messages });

    const fileSnapshots = files
      ? await buildFileSnapshots(mongoose, chosen.messages, author)
      : undefined;
    const expiredAt = input.expiredAt ?? undefined;
    /** Before the row exists, because from then on members open these files. */
    await holdFiles(
      mongoose,
      (fileSnapshots ?? []).map((snapshot) => snapshot.file_id),
      holdScope(author),
      { expiredAt },
    );

    const now = await readHistory(author, conversationId);
    if (now?.chatProjectId !== projectId) {
      return fail('not_found');
    }
    if (
      chat.playgroundPublication ||
      now.playgroundPublication ||
      chat.messageDeletionInProgress ||
      now.messageDeletionInProgress ||
      now.messageHistoryRevision !== chat.messageHistoryRevision ||
      now.playgroundSequence !== chat.playgroundSequence
    ) {
      return fail('changing');
    }

    /** Left behind in another project by a server that does not know these rows. */
    if (previous && previous.projectId !== projectId) {
      await links().deleteOne({ _id, projectId: previous.projectId });
    }
    const write = () =>
      links()
        .findOneAndUpdate(
          { _id },
          {
            $set: {
              projectId,
              author,
              conversationId,
              title,
              messages: chosen.messages.map((message) => message._id),
              /**
               * The set and the edges are kept as they are now, so later edits of the history need
               * not know this row: what is deleted drops out when it is read.
               */
              fixedMessageSet: true,
              publicParents: chosen.messages.map(({ messageId, parentMessageId }) => ({
                messageId,
                parentMessageId: parentMessageId ?? '',
              })),
              snapshotFiles: files,
              ...(chat.spec && { spec: chat.spec }),
              ...(chosen.target && { targetMessageId: chosen.target }),
              ...(fileSnapshots && { fileSnapshots }),
              ...(expiredAt && { expiredAt }),
            },
            $unset: {
              detached: 1,
              ...(!chat.spec && { spec: 1 }),
              ...(!chosen.target && { targetMessageId: 1 }),
              ...(!fileSnapshots && { fileSnapshots: 1 }),
              ...(!expiredAt && { expiredAt: 1 }),
            },
            $inc: { __v: 1 },
            /** Never sent to anybody. Without one, a lookup of a link by a missing id finds it. */
            $setOnInsert: { shareId: nanoid() },
          },
          { upsert: true, returnDocument: 'after', runValidators: true },
        )
        .select(ROW)
        .lean<Row>();
    /** A second request at the same time can insert first; this one then updates that row. */
    const row = await write().catch((error: { code?: number }) => {
      if (error?.code === 11000) {
        return write();
      }
      throw error;
    });
    if (!row) {
      throw new Error('Shared chat was not written');
    }
    const after = await readHistory(author, conversationId);
    const deleting = after?.messageDeletionInProgress;
    const isSettled = !deleting && after?.messageHistoryRevision === now.messageHistoryRevision;
    const dropped = isSettled ? null : await dropDeleted(input, _id, chosen.messages, deleting);
    return { ok: true, value: toProjectChat(dropped ?? row) };
  }

  async function getProjectChatStatus(
    author: string,
    conversationId: string,
    targetMessageId?: string,
  ): Promise<ProjectChatStatus | null> {
    const [chat, row, all] = await Promise.all([
      readHistory(author, conversationId),
      links()
        .findOne({
          _id: projectChatId(author, conversationId),
          ...activeExpirationFilter<t.ISharedLink>(),
        })
        .select(`${ROW} messages targetMessageId`)
        .lean<Row & Pick<t.ISharedLink, 'messages' | 'targetMessageId'>>(),
      stored()
        .find({ user: author, conversationId })
        .select(COUNTED)
        .sort({ createdAt: 1 })
        .lean<t.IMessage[]>(),
    ]);
    if (!chat) {
      return null;
    }
    const chosen = selectMessages(all, targetMessageId, row?.targetMessageId) ?? { messages: all };
    const files = await buildFileSnapshots(mongoose, chosen.messages, author);
    const known = new Set((row?.messages ?? []).map(String));
    const newer = chosen.messages.filter((message) => !known.has(String(message._id))).length;
    return {
      projectId: chat.chatProjectId ?? null,
      temporary: chat.isTemporary === true,
      messages: chosen.messages.length,
      files: files.length,
      tools: toolNames(chosen.messages),
      shared:
        row && isShared(row, { conversationId, chatProjectId: chat.chatProjectId })
          ? { ...toProjectChat(row), newer }
          : null,
    };
  }

  async function findShared<T extends Row>(
    projectId: string,
    chatId: string,
    select: string = ROW,
  ): Promise<T | null> {
    if (!isValidObjectIdString(chatId)) {
      return null;
    }
    const row = await links().findOne(rowFilter(projectId, chatId)).select(select).lean<T>();
    return row && isShared(row, await chatOf(row)) ? row : null;
  }

  async function getProjectChat(projectId: string, chatId: string): Promise<ProjectChat | null> {
    const row = await findShared(projectId, chatId);
    return row ? toProjectChat(row) : null;
  }

  async function listProjectChats(
    projectId: string,
    { limit, cursor }: { limit: number; cursor?: ProjectChatCursor },
  ): Promise<{ chats: ProjectChat[]; nextCursor: string | null }> {
    const rows = await links()
      .find({
        projectId,
        $and: [
          activeExpirationFilter<t.ISharedLink>(),
          ...(cursor
            ? [
                {
                  $or: [
                    { createdAt: { $lt: cursor.createdAt } },
                    {
                      createdAt: cursor.createdAt,
                      _id: { $lt: new Types.ObjectId(cursor.id) },
                    },
                  ],
                },
              ]
            : []),
        ],
      })
      .select(ROW)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean<Row[]>();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const chats =
      page.length === 0
        ? []
        : await conversations()
            .find({
              conversationId: { $in: page.map((row) => row.conversationId) },
              user: { $in: [...new Set(page.map((row) => row.author ?? ''))] },
              ...activeExpirationFilter<t.IConversation>(),
            })
            .select('conversationId user chatProjectId')
            .lean<Chat[]>();
    const byId = new Map(chats.map((chat) => [`${chat.user}:${chat.conversationId}`, chat]));
    return {
      chats: page
        .filter((row) => isShared(row, byId.get(`${row.author}:${row.conversationId}`)))
        .map(toProjectChat),
      nextCursor:
        rows.length > limit && last?.createdAt
          ? `${last.createdAt.getTime()}_${last._id.toString()}`
          : null,
    };
  }

  async function getProjectChatFile(
    projectId: string,
    chatId: string,
    fileId: string,
  ): Promise<ProjectChatFile | null> {
    const row = await findShared<
      Row & Pick<t.ISharedLink, 'messages' | 'fileSnapshots' | 'snapshotFiles'>
    >(projectId, chatId, `${ROW} messages fileSnapshots`);
    const file = row?.fileSnapshots?.find((snapshot) => snapshot.file_id === fileId);
    if (!row?.author || !file || row.snapshotFiles === false) {
      return null;
    }
    /** The message can be gone since, and its files go with it. */
    const used = await stored().exists({
      _id: { $in: row.messages },
      user: row.author,
      $or: [
        { 'files.file_id': fileId },
        { 'attachments.file_id': fileId },
        { 'content.files.file_id': fileId },
      ],
    });
    return used ? { file, author: row.author } : null;
  }

  async function stopProjectChat(
    projectId: string,
    chatId: string,
    author?: string,
  ): Promise<boolean> {
    if (!isValidObjectIdString(chatId)) {
      return false;
    }
    const { deletedCount } = await links().deleteOne({
      _id: chatId,
      projectId,
      ...(author !== undefined && { author }),
    });
    return deletedCount > 0;
  }

  return {
    shareProjectChat,
    getProjectChatStatus,
    getProjectChat,
    listProjectChats,
    getProjectChatFile,
    stopProjectChat,
  };
}
