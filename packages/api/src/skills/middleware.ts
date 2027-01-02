import path from 'path';
import type { ErrorRequestHandler, Request } from 'express';
import type { FileFilterCallback } from 'multer';

export const SKILL_IMPORT_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.zip', '.skill']);

export const SKILL_IMPORT_TYPE_ERROR = 'Only .md, .zip, and .skill files are allowed';

/** Rejects skill import uploads whose extension is outside the allowed formats. */
export function skillImportFileFilter(
  _req: Request,
  file: Express.Multer.File,
  cb: FileFilterCallback,
): void {
  const ext = path.extname(file.originalname).toLowerCase();
  if (SKILL_IMPORT_EXTENSIONS.has(ext)) {
    cb(null, true);
    return;
  }
  cb(new Error(SKILL_IMPORT_TYPE_ERROR));
}

/** Whether a skill upload middleware error is a client-facing 400 refusal. */
export function isSkillUploadClientError(err: unknown): err is { message: string } {
  if (err == null || typeof err !== 'object' || !('message' in err)) {
    return false;
  }
  const record = err as { name?: unknown; message?: unknown };
  return (
    typeof record.message === 'string' &&
    (record.name === 'MulterError' || record.message === SKILL_IMPORT_TYPE_ERROR)
  );
}

/** Answers 400 for multer and skill import file-type refusals; forwards everything else. */
export const skillUploadErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (isSkillUploadClientError(err)) {
    res.status(400).json({ error: err.message });
    return;
  }
  next(err);
};
