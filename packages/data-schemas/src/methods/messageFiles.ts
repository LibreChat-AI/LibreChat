import type { Model } from 'mongoose';
import type { IMessage, IMongoFile } from '~/types';

type Reference = { file_id?: unknown; filepath?: unknown; user?: unknown };
function reference(item: unknown): Reference | undefined {
  if (!item || typeof item !== 'object') return;
  if ('file_id' in item || 'filepath' in item) return item;
}

function collections(message: IMessage): unknown[][] {
  const arrays: unknown[][] = [];
  if (message.files?.length) arrays.push(message.files);
  if (message.attachments?.length) arrays.push(message.attachments);
  for (const part of message.content ?? []) {
    if (
      part &&
      typeof part === 'object' &&
      'files' in part &&
      Array.isArray(part.files) &&
      part.files.length
    ) {
      arrays.push(part.files);
    }
  }
  return arrays;
}

/** Message rows keep their original attachment snapshots for restore. Filter only
 * the lean copies being returned, with one metadata lookup for the whole page. */
export async function hideTrashedMessageFiles(
  mongoose: typeof import('mongoose'),
  messages: IMessage[],
  owner?: string,
): Promise<IMessage[]> {
  const groups = messages.flatMap((message) =>
    collections(message).map((items) => ({ items, user: message.user ?? owner })),
  );
  if (!groups.length) return messages;
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const group of groups) {
    for (const item of group.items) {
      const ref = reference(item);
      if (typeof ref?.file_id === 'string') ids.add(ref.file_id);
      if (typeof ref?.filepath === 'string') paths.add(ref.filepath);
    }
  }
  if (!ids.size && !paths.size) return messages;
  const files = mongoose.models.File as Model<IMongoFile>;
  const hidden = await files
    .find({
      trashedAt: { $ne: null },
      $or: [{ file_id: { $in: [...ids] } }, { filepath: { $in: [...paths] } }],
    })
    .select('file_id filepath user -_id')
    .lean<Array<{ file_id: string; filepath: string; user: unknown }>>();
  if (!hidden.length) return messages;
  const hiddenIds = new Set(hidden.map((file) => file.file_id));
  const ownedIds = new Set(hidden.map((file) => JSON.stringify([String(file.user), file.file_id])));
  const hiddenPaths = new Set(hidden.map((file) => file.filepath));
  for (const { items, user } of groups) {
    let count = 0;
    for (const item of items) {
      const ref = reference(item);
      const principal = ref?.user ?? user;
      const hiddenById =
        typeof ref?.file_id === 'string' &&
        (principal == null
          ? hiddenIds.has(ref.file_id)
          : ownedIds.has(JSON.stringify([String(principal), ref.file_id])));
      if (hiddenById || (typeof ref?.filepath === 'string' && hiddenPaths.has(ref.filepath))) {
        continue;
      }
      items[count++] = item;
    }
    items.length = count;
  }
  return messages;
}

/** Remove stored snapshots after storage deletion succeeds and before the trash record
 * disappears. Retrying any of these pulls is safe after a partial database failure. */
export async function detachPurgedMessageFile(
  mongoose: typeof import('mongoose'),
  file: Pick<IMongoFile, 'file_id' | 'user' | 'tenantId' | 'filepath'>,
): Promise<void> {
  const messages = mongoose.models.Message as Model<IMessage>;
  const user = String(file.user);
  const identity = { file_id: file.file_id };
  for (const field of ['files', 'attachments', 'content.files']) {
    const path = field === 'content.files' ? 'content.$[part].files' : field;
    const options =
      field === 'content.files' ? { arrayFilters: [{ 'part.files': { $type: 'array' } }] } : {};
    const refs = [
      { scope: { user }, match: { ...identity, $or: [{ user }, { user: null }] } },
      { scope: { user: { $ne: user } }, match: { ...identity, user } },
      ...(file.filepath ? [{ scope: {}, match: { filepath: file.filepath } }] : []),
    ];
    for (const { scope, match } of refs) {
      await messages.updateMany(
        { tenantId: file.tenantId ?? null, ...scope, [field]: { $elemMatch: match } },
        { $pull: { [path]: match } },
        { ...options, timestamps: false },
      );
    }
  }
}
