import { FileContext } from 'librechat-data-provider';
import type { ClientSession, Model } from 'mongoose';
import type { IConversation, IMessage, IMongoFile } from '~/types';

type References = { files?: { file_id?: string }[]; attachments?: { file_id?: string }[] };

function fileIds(message: References): string[] {
  return [...(message.files ?? []), ...(message.attachments ?? [])]
    .map((file) => file?.file_id)
    .filter((id): id is string => typeof id === 'string');
}

/** A fork reuses the original file IDs. Check permanent holders before expiring file bytes. */
export async function retainConversationFiles(
  mongoose: typeof import('mongoose'),
  scope: { user: string; tenantId: string | null; conversationId: string },
  expiredAt: Date,
  session?: ClientSession,
): Promise<void> {
  if (!mongoose.isObjectIdOrHexString(scope.user)) return;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const File = mongoose.models.File as Model<IMongoFile>;
  const owner = { user: scope.user, tenantId: scope.tenantId };
  const others = {
    tenantId: scope.tenantId,
    expiredAt: null,
    $nor: [{ user: scope.user, conversationId: scope.conversationId }],
  };
  const eligible = {
    ...owner,
    context: {
      $nin: [
        FileContext.agents,
        FileContext.assistants,
        FileContext.skill_file,
        FileContext.avatar,
      ],
    },
  };
  const pending = new Set<string>();
  const flush = async () => {
    if (!pending.size) return;
    const ids = { $in: [...pending] };
    const holders = Conversation.find({ ...others, files: ids })
      .select('files')
      .session(session ?? null)
      .lean<Pick<IConversation, 'files'>[]>()
      .cursor();
    for await (const holder of holders) {
      for (const id of holder.files ?? []) pending.delete(id);
    }
    if (pending.size) {
      const rows = Message.find({
        ...others,
        $or: [{ 'files.file_id': ids }, { 'attachments.file_id': ids }],
      })
        .select('files.file_id attachments.file_id')
        .session(session ?? null)
        .lean<References[]>()
        .cursor();
      for await (const row of rows) {
        for (const id of fileIds(row)) pending.delete(id);
      }
    }
    const shared = ids.$in.filter((id) => !pending.has(id));
    if (shared.length) {
      await File.updateMany(
        { ...eligible, file_id: { $in: shared }, expiredAt: { $ne: null } },
        { $unset: { expiredAt: 1 } },
        { timestamps: false, session },
      );
    }
    if (pending.size) {
      await File.updateMany(
        { ...eligible, file_id: { $in: [...pending] }, expiredAt: { $ne: expiredAt } },
        { $set: { expiredAt } },
        { timestamps: false, session },
      );
    }
    pending.clear();
  };
  // Limit the size of Mongo's $in predicate even on a large imported history.
  const add = async (ids: string[]) => {
    for (const id of ids) {
      pending.add(id);
      if (pending.size === 256) await flush();
    }
  };
  const parent = await Conversation.findOne(scope)
    .select('files')
    .session(session ?? null)
    .lean<Pick<IConversation, 'files'>>();
  await add(parent?.files ?? []);
  const messages = Message.find({
    ...scope,
    $or: [{ 'files.0': { $exists: true } }, { 'attachments.0': { $exists: true } }],
  })
    .select('files.file_id attachments.file_id')
    .session(session ?? null)
    .lean<References[]>()
    .cursor();
  for await (const row of messages) await add(fileIds(row));
  const owned = File.find(scope)
    .select('file_id')
    .session(session ?? null)
    .lean<Pick<IMongoFile, 'file_id'>[]>()
    .cursor();
  for await (const file of owned) await add([file.file_id]);
  await flush();
}
