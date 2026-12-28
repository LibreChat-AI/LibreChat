import { logger } from '@librechat/data-schemas';
import { FileSources, resolveSandboxFilename } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { Readable } from 'stream';
import { disposeCodeApiUploadSource } from '../utils/code';
import { buildShareFileEtag } from '../shared-links/http';
import { resolveDownloadPath } from '../storage/path';

/** A stored file as its reader gets it, whoever it belongs to. */
export interface ResponderFile {
  file_id: string;
  filename: string;
  filepath: string;
  type?: string;
  source?: string | null;
  bytes?: number | null;
  storageKey?: string | null;
  previewRevision?: string | number | null;
}

type Disposition = 'inline' | 'attachment';

export interface FileResponderDeps {
  getStrategyFunctions: (source: string) => {
    getDownloadStream?: (req: Request, filepath: string) => Promise<Readable>;
    getDownloadURL?: (options: {
      req: Request;
      file: ResponderFile;
      customFilename: string;
      contentType: string;
    }) => Promise<string | null | undefined>;
  };
  cleanFileName: (filename: string) => string;
  getContentDisposition: (filename: string, disposition: Disposition) => string;
}

export interface ServeFileOptions {
  disposition: Disposition;
  /** Extracted text, for a file that is kept as text and has no stored bytes. */
  text?: string | null;
  /** Answers with a signed storage URL where the storage can make one. That URL works without
   *  the caller's checks until it expires. */
  direct?: boolean;
}

export type ServeFile = (
  req: Request,
  res: Response,
  file: ResponderFile,
  options: ServeFileOptions,
) => Promise<void>;

/**
 * MIME types that are safe to render inline. Everything else (text/html, SVG,
 * and other active content) is served as an `attachment` so a reader
 * can't execute somebody else's uploaded bytes under the app origin by opening the URL directly.
 */
const SAFE_INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/x-icon',
  'application/pdf',
]);

const DIRECT_SOURCES = new Set<string>([FileSources.s3, FileSources.cloudfront]);

function send(stream: Readable, res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('error', onError);
      res.removeListener('finish', onFinish);
      res.removeListener('close', onClose);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      if (!stream.destroyed) {
        disposeCodeApiUploadSource(stream);
      }
      resolve();
    };
    stream.once('error', onError);
    res.once('finish', onFinish);
    res.once('close', onClose);
    stream.pipe(res);
  });
}

/**
 * Serves a stored file to somebody who may not own it. The caller has checked, in this request,
 * that they may read it: every answer is marked to be revalidated, so a browser's copy does not
 * outlive that right.
 */
export function createFileResponder({
  cleanFileName,
  getStrategyFunctions,
  getContentDisposition,
}: FileResponderDeps): ServeFile {
  return async (req, res, file, { disposition: requested, text, direct = false }) => {
    const source = file.source || FileSources.local;
    const etag = buildShareFileEtag(file);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    if (source === FileSources.text) {
      if (text == null) {
        res.status(404).send('No file content found');
        return;
      }
      const filename = file.filename?.toLowerCase().endsWith('.txt')
        ? file.filename
        : `${file.filename || file.file_id}.txt`;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', getContentDisposition(filename, requested));
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send(text);
      return;
    }

    const { getDownloadStream, getDownloadURL } = getStrategyFunctions(source);
    if (direct && getDownloadURL && DIRECT_SOURCES.has(source)) {
      try {
        const url = await getDownloadURL({
          req,
          file,
          customFilename: resolveSandboxFilename(cleanFileName(file.filename), file.type),
          contentType: file.type || 'application/octet-stream',
        });
        if (url) {
          res.setHeader('Cache-Control', 'no-store');
          res.redirect(302, url);
          return;
        }
      } catch (error) {
        logger.warn('[serveFile] Download URL generation failed, streaming instead:', error);
      }
    }
    if (!getDownloadStream) {
      res.status(501).send('Not Implemented');
      return;
    }

    /* A query string is part of some storage URLs; a strategy that reads a path strips its own. */
    const path = resolveDownloadPath(file) || '';
    const stream = await getDownloadStream(req, path);
    const inline = requested === 'inline' && file.type != null && SAFE_INLINE_TYPES.has(file.type);
    const disposition = inline ? 'inline' : 'attachment';
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const filename = resolveSandboxFilename(file.filename, file.type);
    res.setHeader('Content-Disposition', getContentDisposition(filename, disposition));
    res.setHeader('Content-Type', inline && file.type ? file.type : 'application/octet-stream');
    await send(stream, res);
  };
}
