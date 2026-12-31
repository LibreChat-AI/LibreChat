import { resolveSandboxFilename } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { FileResponderDeps, ResponderFile } from './serve';
import { sanitizeClientFile } from '~/cdn/response';

type Metadata = Record<string, unknown> & Partial<Pick<TFile, 'source' | 'filepath'>>;
type StoredFile = object & { toObject?: () => object };

/**
 * Security allowlist: excludes internal ids, owner and tenant identifiers, and extracted text.
 * `filepath` stays included because cached records need it for previews and deletes.
 */
const METADATA_FIELDS = new Set([
  'conversationId',
  'message',
  'file_id',
  'temp_file_id',
  'bytes',
  'model',
  'embedded',
  'filename',
  'filepath',
  'storageKey',
  'storageRegion',
  'object',
  'type',
  'usage',
  'context',
  'source',
  'filterSource',
  'width',
  'height',
  'expiresAt',
  'preview',
  'textFormat',
  'status',
  'previewError',
  'createdAt',
  'updatedAt',
]);

/**
 * The file record a download response carries. The client caches it, so a private image's link has
 * to be the one a browser can load.
 */
export function getDownloadFileMetadata(file: StoredFile, env: NodeJS.ProcessEnv): Metadata {
  const record = typeof file.toObject === 'function' ? file.toObject() : file;
  const metadata: Metadata = Object.fromEntries(
    Object.entries(record).filter(
      ([key, value]) => METADATA_FIELDS.has(key) && value !== undefined,
    ),
  );
  return sanitizeClientFile(metadata, env);
}

export interface FileDownloadDeps extends FileResponderDeps {
  env: NodeJS.ProcessEnv;
}

export interface FileDownload {
  /** A signed storage URL and the name it saves under, where the storage can make one. */
  getDirect: (
    req: Request,
    file: ResponderFile,
  ) => Promise<{ url: string; filename: string } | null>;
  setHeaders: (res: Response, file: ResponderFile) => void;
}

/** How a person's own file is named and described when they download it. */
export function createFileDownload({
  cleanFileName,
  getStrategyFunctions,
  getContentDisposition,
  env,
}: FileDownloadDeps): FileDownload {
  return {
    async getDirect(req, file) {
      const { getDownloadURL } = getStrategyFunctions(file.source ?? '');
      if (!getDownloadURL) {
        return null;
      }
      const filename = resolveSandboxFilename(cleanFileName(file.filename), file.type);
      const url = await getDownloadURL({
        req,
        file,
        customFilename: filename,
        contentType: file.type || 'application/octet-stream',
      });
      return url ? { url, filename } : null;
    },
    setHeaders(res, file) {
      const filename = resolveSandboxFilename(file.filename, file.type);
      res.setHeader('Content-Disposition', getContentDisposition(filename, 'attachment'));
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'X-File-Metadata',
        encodeURIComponent(JSON.stringify(getDownloadFileMetadata(file, env))),
      );
    },
  };
}
