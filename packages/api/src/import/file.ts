import { createReadStream } from 'node:fs';
import { conversationImportsSchema } from 'librechat-data-provider';
import type { ConversationImportLimits } from 'librechat-data-provider';
import { ConversationImportError } from '~/conversations/import';
import { ZipBombError } from '~/files/documents/zipSafety';
import { InvalidExport, parse, read } from './archive';

/** Reads one JSON export under the `conversationImports` limits that import jobs apply. */
export async function readJsonExport(
  path: string,
  config?: Partial<ConversationImportLimits>,
): Promise<unknown> {
  const limits = conversationImportsSchema.parse(config ?? {});
  let bytes: Buffer;
  try {
    bytes = await read(
      createReadStream(path),
      Math.min(limits.maxTotalBytes, limits.maxEntryBytes),
    );
  } catch (error) {
    if (error instanceof ZipBombError) {
      throw new ConversationImportError('File exceeds the maximum allowed size', 413);
    }
    throw error;
  }
  try {
    return parse(bytes, limits);
  } catch (error) {
    if (error instanceof ZipBombError) {
      throw new ConversationImportError('Conversation export is too complex', 400);
    }
    if (error instanceof InvalidExport) {
      throw new ConversationImportError('File is not valid JSON', 400);
    }
    throw error;
  }
}
