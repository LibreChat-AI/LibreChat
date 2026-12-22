import { createHash } from 'node:crypto';
import type { ClientSession, Model } from 'mongoose';
import type { ISharedLink } from '~/types';

/**
 * One row per chat, at an id that follows from whose chat it is. Two requests at once write the
 * same row without a unique index, which would have to exist before the first write. It is an
 * address and not a secret: it opens nothing for somebody who may not open the project.
 */
export const projectChatId = (author: string, conversationId: string): string =>
  createHash('sha256')
    .update(JSON.stringify([author, conversationId]))
    .digest('hex')
    .slice(0, 24);

/** Absent where only some models are registered. */
const rows = (mongoose: typeof import('mongoose')): Model<ISharedLink> | undefined =>
  mongoose.models.SharedLink;

/** Ends the sharing of one chat. Comes before the chat itself changes. */
export async function unshareProjectChat(
  mongoose: typeof import('mongoose'),
  author: string,
  conversationId: string,
): Promise<void> {
  await rows(mongoose)?.deleteOne({ _id: projectChatId(author, conversationId) });
}

/** Ends the sharing of every chat in projects that are deleted. */
export async function unshareProjects(
  mongoose: typeof import('mongoose'),
  projectIds: string[],
): Promise<void> {
  await rows(mongoose)?.deleteMany({ projectId: { $in: projectIds } });
}

/** The chats leave these projects because the author lost access, and stay shared. */
export async function detachProjectChats(
  mongoose: typeof import('mongoose'),
  author: string,
  projectIds: string[],
): Promise<void> {
  await rows(mongoose)?.updateMany(
    { author, projectId: { $in: projectIds } },
    { $set: { detached: true } },
    { timestamps: false },
  );
}

/**
 * Takes a message out of what is shared, before it is deleted. The new revision comes with it: a
 * member who has the chat open picks the branch to continue by its place in the list.
 */
export async function dropSharedMessage(
  mongoose: typeof import('mongoose'),
  author: string,
  conversationId: string,
  message: NonNullable<ISharedLink['messages']>[number],
): Promise<void> {
  await rows(mongoose)?.updateOne(
    { _id: projectChatId(author, conversationId), messages: message },
    { $pull: { messages: message }, $inc: { __v: 1 } },
  );
}

/** The shared chat ends when the chat does. */
export async function expireProjectChat(
  mongoose: typeof import('mongoose'),
  {
    author,
    conversationId,
    expiredAt,
  }: { author: string; conversationId: string; expiredAt: Date },
  session?: ClientSession,
): Promise<void> {
  await rows(mongoose)?.updateOne(
    { _id: projectChatId(author, conversationId) },
    { $set: { expiredAt } },
    { timestamps: false, session },
  );
}
