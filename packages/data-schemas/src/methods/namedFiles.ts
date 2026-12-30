import type { Model } from 'mongoose';
import type { FilePlace, IMongoFile } from '~/types';
import { NOT_DELETING_FILTER } from './fileHolds';

type NamedFile = Pick<
  IMongoFile,
  'file_id' | 'filename' | 'type' | 'bytes' | 'width' | 'height' | 'llmDeliveryPath'
> & { parts: number[] };

/**
 * What a message shows of the stored files it names, in their order. A file that someone else owns
 * or that is gone is left out. The storage address and the text stay with the file. `parts` are the
 * places in the content of the message that the file stands for.
 */
export async function readNamedFiles(
  mongoose: typeof import('mongoose'),
  named: readonly FilePlace[],
  { user, tenantId }: { user: string; tenantId?: string },
): Promise<NamedFile[]> {
  const File = mongoose.models.File as Model<IMongoFile>;
  const places = new Map<string, number[]>();
  for (const { file_id, part } of named) {
    places.set(file_id, [...(places.get(file_id) ?? []), part]);
  }
  const files = await File.find({
    file_id: { $in: [...places.keys()] },
    user,
    tenantId: tenantId ?? null,
    trashedAt: null,
    ...NOT_DELETING_FILTER,
  })
    .select('-_id file_id filename type bytes width height llmDeliveryPath')
    .lean<Omit<NamedFile, 'parts'>[]>();
  const byId = new Map(files.map((file) => [file.file_id, file]));
  return [...places].flatMap(([id, parts]) => {
    const file = byId.get(id);
    return file ? [{ ...file, parts }] : [];
  });
}
