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
    $and: [{ $or: [{ expiredAt: null }, { expiredAt: { $gt: expiredAt } }] }],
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
    const deadlines = new Map(ids.$in.map((id) => [id, expiredAt.getTime()]));
    const hold = (references: string[], deadline?: Date | null) => {
      const until = deadline?.getTime() ?? Infinity;
      for (const id of references) {
        const current = deadlines.get(id);
        if (current != null && until > current) deadlines.set(id, until);
      }
    };
    const holders = Conversation.find({ ...others, files: ids })
      .select('files expiredAt')
      .session(session ?? null)
      .lean<Pick<IConversation, 'files' | 'expiredAt'>[]>()
      .cursor();
    for await (const holder of holders) hold(holder.files ?? [], holder.expiredAt);

    const rows = Message.find({
      ...others,
      $or: [{ 'files.file_id': ids }, { 'attachments.file_id': ids }],
    })
      .select('files.file_id attachments.file_id expiredAt')
      .session(session ?? null)
      .lean<(References & { expiredAt?: Date })[]>()
      .cursor();
    for await (const row of rows) hold(fileIds(row), row.expiredAt);
    const groups = new Map<number, string[]>();
    for (const [id, time] of deadlines) {
      const group = groups.get(time);
      if (group) group.push(id);
      else groups.set(time, [id]);
    }
    for (const [time, group] of groups) {
      const deadline = Number.isFinite(time) ? new Date(time) : null;
      await File.updateMany(
        { ...eligible, file_id: { $in: group }, expiredAt: { $ne: deadline } },
        deadline ? { $set: { expiredAt: deadline } } : { $unset: { expiredAt: 1 } },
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
