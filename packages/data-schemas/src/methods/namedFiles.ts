import type { Model } from 'mongoose';
import type { IMongoFile } from '~/types';

type NamedFile = Pick<
  IMongoFile,
  'file_id' | 'filename' | 'type' | 'bytes' | 'width' | 'height' | 'llmDeliveryPath'
>;

/**
 * What a message shows of the stored files it names, in their order. A file that someone else owns
 * or that is gone is left out. The storage address and the text stay with the file.
 */
export async function readNamedFiles(
  mongoose: typeof import('mongoose'),
  ids: string[],
  { user, tenantId }: { user: string; tenantId?: string },
): Promise<NamedFile[]> {
  const File = mongoose.models.File as Model<IMongoFile>;
  const files = await File.find({
    file_id: { $in: ids },
    user,
    ...(tenantId && { tenantId }),
    trashedAt: null,
  })
    .select('-_id file_id filename type bytes width height llmDeliveryPath')
    .lean<NamedFile[]>();
  const byId = new Map(files.map((file) => [file.file_id, file]));
  return [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
}
