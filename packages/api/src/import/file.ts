import { createReadStream } from 'node:fs';
import { conversationImportsSchema } from 'librechat-data-provider';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ConversationImportLimits } from 'librechat-data-provider';
import { ConversationImportError } from '~/conversations/import';
import { ZipBombError } from '~/files/documents/zipSafety';
import { InvalidExport, parse, read } from './archive';

/** Wraps legacy `/api/convos/import` single-file upload middleware so client upload errors map to 4xx. */
export function createLegacyImportUploadMiddleware(uploadSingle: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    uploadSingle(req, res, (err: unknown) => {
      if (err && typeof err === 'object') {
        const record = err as { code?: unknown; name?: unknown };
        if (record.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ message: 'File exceeds the maximum allowed size' });
          return;
        }
        if (record.name === 'MulterError') {
          res.status(400).json({ error: 'invalid_request', message: 'Invalid file upload' });
          return;
        }
      }
      if (err) {
        next(err);
        return;
      }
      if (!(req as Request & { file?: unknown }).file) {
        res.status(400).json({ error: 'invalid_request', message: 'No file provided' });
        return;
      }
      next();
    });
  };
}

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
