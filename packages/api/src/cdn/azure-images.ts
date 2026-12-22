import { pipeline } from 'node:stream';
import { logger } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import { getSafeErrorMetadata } from '../utils/errors';
import { stripAzureBlobURL } from './azure-url';

/** The part of `@azure/storage-blob`'s `ContainerClient` these reads use. */
type Container = {
  getBlobClient: (name: string) => {
    url: string;
    getProperties: () => Promise<{ contentLength?: number }>;
    download: () => Promise<{ readableStreamBody?: NodeJS.ReadableStream }>;
  };
};

export type AzureImageDeps = {
  env: NodeJS.ProcessEnv;
  getContainer: () => Promise<Container | null>;
};

/** A blob an image path can name, with the URL its upload recorded. */
export type AzureImage = { blob: string; url: string };

/** What image authorization decided for a private blob, left on `res.locals.azureImage`. */
export type AzureImageAccess = { blob: string } | { status: 401 | 403 | 404 };

const OWNER_PATTERN = /^[a-f0-9]{24}$/i;
const IMAGE_FOLDERS = ['images', 'uploads'];
const IMAGE_TYPES: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/**
 * A private container refuses an unsigned read, so its images go through the app's `/images`
 * route whichever credential the server holds: a connection string or a managed identity. Public
 * access follows the storage strategy: anything other than `true` creates a private container.
 */
export function isPrivateAzureRead(env: NodeJS.ProcessEnv): boolean {
  return (
    (env.AZURE_STORAGE_PUBLIC_ACCESS ?? 'true').toLowerCase() !== 'true' &&
    Boolean(env.AZURE_STORAGE_CONNECTION_STRING || env.AZURE_STORAGE_ACCOUNT_NAME)
  );
}

const getImageType = (file: string): string | undefined =>
  IMAGE_TYPES[file.slice(file.lastIndexOf('.') + 1).toLowerCase()];

/** Whether `<folder>/<owner>/<file>` is the layout image, avatar and file uploads use. */
export function isAzureImage(folder: string, owner: string, file: string): boolean {
  return (
    IMAGE_FOLDERS.includes(folder) &&
    OWNER_PATTERN.test(owner) &&
    file !== '.' &&
    file !== '..' &&
    !/[/\\\0]/.test(file) &&
    getImageType(file) != null
  );
}

/** Resolves an `/images/<owner>/<file>` path to the private blobs it can name. */
export function createAzureImageResolver({
  env,
  getContainer,
}: AzureImageDeps): (owner: string, file: string) => Promise<AzureImage[]> {
  return async (owner, file) => {
    const folders = IMAGE_FOLDERS.filter((folder) => isAzureImage(folder, owner, file));
    if (!isPrivateAzureRead(env) || folders.length === 0) {
      return [];
    }
    const container = await getContainer();
    if (!container) {
      return [];
    }
    return folders.map((folder) => {
      const blob = `${folder}/${owner}/${file}`;
      return { blob, url: stripAzureBlobURL(container.getBlobClient(blob).url) };
    });
  };
}

/**
 * Streams the private blob image authorization granted. The blob name comes only from that grant,
 * never from the request, so a request without one reads nothing. Mount it after the local static
 * files, so local images never wait on Azure.
 */
export function createAzureImageHandler({
  getContainer,
}: Pick<AzureImageDeps, 'getContainer'>): RequestHandler {
  return async (req, res, next) => {
    const access: AzureImageAccess | undefined = res.locals.azureImage;
    if (!access || (req.method !== 'GET' && req.method !== 'HEAD')) {
      return next();
    }
    if ('status' in access) {
      res.sendStatus(access.status);
      return;
    }
    try {
      const blob = (await getContainer())?.getBlobClient(access.blob);
      const setHeaders = () => {
        res.setHeader('Content-Type', getImageType(access.blob) ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Vary', 'Cookie');
        res.setHeader('X-Content-Type-Options', 'nosniff');
      };
      /* A HEAD answer carries no body, so it asks for the blob's properties and reads none of it. */
      if (blob && req.method === 'HEAD') {
        const { contentLength } = await blob.getProperties();
        setHeaders();
        if (contentLength != null) {
          res.setHeader('Content-Length', contentLength);
        }
        res.end();
        return;
      }
      const body = (await blob?.download())?.readableStreamBody;
      if (!body) {
        return next();
      }
      setHeaders();
      pipeline(body, res, (error) => {
        if (error && !res.writableFinished) {
          logger.warn('[azureImages] Image stream ended early', getSafeErrorMetadata(error));
        }
      });
    } catch (error) {
      const metadata = getSafeErrorMetadata(error);
      if (metadata.status === 404) {
        return next();
      }
      logger.error('[azureImages] Image read failed', metadata);
      res.sendStatus(502);
    }
  };
}
