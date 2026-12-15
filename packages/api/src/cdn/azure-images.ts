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

const OWNER_PATTERN = /^[a-f0-9]{24}$/i;
const IMAGE_TYPES: Record<string, string> = {
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/**
 * A SAS connection string cannot sign a read for one blob, and a private container refuses an
 * unsigned one, so images in such a container are read through the app's `/images` route.
 * Public access follows the storage strategy: anything other than `true` creates a private container.
 */
export function isPrivateAzureRead(env: NodeJS.ProcessEnv): boolean {
  return (
    (env.AZURE_STORAGE_PUBLIC_ACCESS ?? 'true').toLowerCase() !== 'true' &&
    (env.AZURE_STORAGE_CONNECTION_STRING ?? '')
      .split(';')
      .some((part) => part.trim().startsWith('SharedAccessSignature='))
  );
}

/** Image type of an `images/<owner>/<file>` blob, the layout image and avatar uploads use. */
export function getAzureImageType(owner: string, file: string): string | undefined {
  if (
    !OWNER_PATTERN.test(owner) ||
    !file ||
    file === '.' ||
    file === '..' ||
    /[/\\\0]/.test(file)
  ) {
    return undefined;
  }
  return IMAGE_TYPES[file.slice(file.lastIndexOf('.') + 1).toLowerCase()];
}

/** The URL the upload recorded for an `/images/<owner>/<file>` path read from a private container. */
export function createAzureImageURL({
  env,
  getContainer,
}: AzureImageDeps): (owner: string, file: string) => Promise<string | undefined> {
  return async (owner, file) => {
    if (!isPrivateAzureRead(env) || !getAzureImageType(owner, file)) {
      return undefined;
    }
    const container = await getContainer();
    return container
      ? stripAzureBlobURL(container.getBlobClient(`images/${owner}/${file}`).url)
      : undefined;
  };
}

/**
 * Streams an authorized `/images/<owner>/<file>` request from a private container. Mount it after
 * image authorization and the local static files, so local images never wait on Azure.
 */
export function createAzureImageHandler({ env, getContainer }: AzureImageDeps): RequestHandler {
  return async (req, res, next) => {
    if (!isPrivateAzureRead(env) || (req.method !== 'GET' && req.method !== 'HEAD')) {
      return next();
    }
    const [empty, owner = '', encoded = '', ...rest] = req.path.split('/');
    let file = '';
    try {
      file = decodeURIComponent(encoded);
    } catch {
      return next();
    }
    const type = empty === '' && rest.length === 0 ? getAzureImageType(owner, file) : undefined;
    if (!type) {
      return next();
    }
    try {
      const blob = (await getContainer())?.getBlobClient(`images/${owner}/${file}`);
      const setHeaders = () => {
        res.setHeader('Content-Type', type);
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
