import { Readable, pipeline } from 'node:stream';
import { logger } from '@librechat/data-schemas';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import type { RequestHandler } from 'express';
import { setUploadedImageSecurityHeaders } from '../images/headers';
import { getSafeErrorMetadata } from '../utils/errors';
import { getInlineImageType } from '../files/mime';
import { isEnabled } from '../utils/common';

export type S3ImageFolder = 'images' | 'uploads' | 'avatars';
export type S3ImageDeps = {
  env: NodeJS.ProcessEnv;
  getClient: () => Pick<S3Client, 'send'> | null;
};
export type S3Image = { key: string; urls: string[]; folder: S3ImageFolder; tenantId?: string };
export type S3ImageAccess = { key: string } | { status: 401 | 403 | 404 };

const OWNER_PATTERN = /^[a-f0-9]{24}$/i;
const FOLDERS: readonly S3ImageFolder[] = ['images', 'uploads', 'avatars'];

const isSafeSegment = (value: string): boolean =>
  value.length > 0 && value !== '.' && value !== '..' && !/[/\\\0]/.test(value);

/** Whether `<folder>/<owner>/<file>` is an S3 image or avatar layout safe to serve inline. */
export const isS3Image = (folder: string, owner: string, file: string): boolean =>
  (FOLDERS as readonly string[]).includes(folder) &&
  OWNER_PATTERN.test(owner) &&
  isSafeSegment(file) &&
  getInlineImageType(file) != null;

const tryURL = (value: string): URL | undefined => {
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
      return url;
    }
  } catch {
    return undefined;
  }
  return undefined;
};

/** URL prefixes belonging to the configured S3 bucket and endpoint. */
export function getS3ImageBases(env: NodeJS.ProcessEnv): URL[] {
  const { AWS_BUCKET_NAME: bucket, AWS_REGION: region, AWS_ENDPOINT_URL: endpoint } = env;
  if (!bucket || !region) return [];
  const encodedBucket = encodeURIComponent(bucket);
  if (endpoint) {
    const base = tryURL(endpoint);
    if (!base) return [];
    const prefix = base.pathname.replace(/\/+$/, '');
    const bases: URL[] = [new URL(`${base.origin}${prefix}/${encodedBucket}/`)];
    if (!isEnabled(env.AWS_FORCE_PATH_STYLE)) {
      const vhost = tryURL(`${base.protocol}//${bucket}.${base.host}${prefix}/`);
      if (vhost) bases.unshift(vhost);
    }
    return bases;
  }
  const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  const hosts = [
    `s3.${region}.${domain}`,
    `s3-${region}.${domain}`,
    `s3.dualstack.${region}.${domain}`,
    ...(region === 'us-east-1' ? [`s3.${domain}`] : []),
  ];
  return hosts.flatMap((host) =>
    [tryURL(`https://${bucket}.${host}/`), tryURL(`https://${host}/${encodedBucket}/`)].filter(
      (url): url is URL => url != null,
    ),
  );
}

/** AWS SigV4 percent-encodes RFC 3986 sub-delimiters that `encodeURIComponent` leaves raw. */
const encodeS3Segment = (segment: string): string =>
  encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const encodeKeyVariants = (key: string): string[] => {
  const parts = key.split('/');
  const std = parts.map(encodeURIComponent).join('/');
  const rfc = parts.map(encodeS3Segment).join('/');
  return std === rfc ? [std] : [rfc, std];
};

/** Points an image or avatar matching one of `bases` at the authorized `/images` route. */
export function toS3ImagePathFromBases(value: string, bases: readonly URL[]): string | undefined {
  if (bases.length === 0 || (!value.startsWith('https://') && !value.startsWith('http://'))) {
    return undefined;
  }
  const url = tryURL(value);
  const matched =
    url &&
    bases.find((base) => url.origin === base.origin && url.pathname.startsWith(base.pathname));
  if (!matched) return undefined;
  const parts = url.pathname.slice(matched.pathname.length).split('/');
  const isTenant = parts.length === 5 && parts[0] === 't';
  if (parts.length !== 3 && !isTenant) return undefined;
  try {
    if (isTenant && !isSafeSegment(decodeURIComponent(parts[1]))) return undefined;
    const [folder, owner, encoded] = isTenant ? parts.slice(2) : parts;
    const file = decodeURIComponent(encoded);
    return isS3Image(folder, owner, file)
      ? `/images/${owner}/${encodeURIComponent(file)}`
      : undefined;
  } catch {
    return undefined;
  }
}

export const toS3ImagePath = (value: string, env: NodeJS.ProcessEnv): string | undefined =>
  toS3ImagePathFromBases(value, getS3ImageBases(env));

/** Resolves an `/images/<owner>/<file>` path to the S3 objects it can name. */
export function createS3ImageResolver({
  env,
}: Pick<S3ImageDeps, 'env'>): (owner: string, file: string, tenantId?: string | null) => S3Image[] {
  let cachedKey: string | undefined;
  let cachedBases: URL[] = [];
  return (owner, file, tenantId) => {
    const envKey = `${env.AWS_BUCKET_NAME ?? ''}\0${env.AWS_REGION ?? ''}\0${env.AWS_ENDPOINT_URL ?? ''}\0${env.AWS_FORCE_PATH_STYLE ?? ''}`;
    if (envKey !== cachedKey) {
      cachedKey = envKey;
      cachedBases = getS3ImageBases(env);
    }
    if (cachedBases.length === 0 || !isS3Image('images', owner, file)) return [];
    const scopes: Array<string | undefined> =
      tenantId && isSafeSegment(tenantId) ? [tenantId, undefined] : [undefined];
    return scopes.flatMap((scope) =>
      FOLDERS.map((folder) => {
        const key = scope ? `t/${scope}/${folder}/${owner}/${file}` : `${folder}/${owner}/${file}`;
        const encoded = encodeKeyVariants(key);
        const urls = cachedBases.flatMap((base) => encoded.map((e) => `${base.href}${e}`));
        return { key, urls, folder, ...(scope ? { tenantId: scope } : {}) };
      }),
    );
  };
}

const NOT_FOUND_CODES = new Set(['NoSuchKey', 'NotFound']);
const SINGLE_BYTE_RANGE = /^bytes=(?:\d+-\d*|-\d+)$/;

type S3ErrorLike = { name?: string; code?: string; $metadata?: { httpStatusCode?: number } };

const s3HttpStatus = (error: unknown): number | undefined =>
  (error as S3ErrorLike)?.$metadata?.httpStatusCode ?? getSafeErrorMetadata(error).status;

function isS3NotFoundError(error: unknown): boolean {
  const err = error as S3ErrorLike;
  if (err?.name === 'NoSuchBucket' || err?.code === 'NoSuchBucket') return false;
  return (
    NOT_FOUND_CODES.has(err?.name ?? '') ||
    NOT_FOUND_CODES.has(err?.code ?? '') ||
    s3HttpStatus(error) === 404
  );
}

const isS3NotModified = (error: unknown): boolean => {
  const err = error as S3ErrorLike;
  return err?.name === 'NotModified' || err?.code === 'NotModified' || s3HttpStatus(error) === 304;
};

const isS3InvalidRange = (error: unknown): boolean => {
  const err = error as S3ErrorLike;
  return (
    err?.name === 'InvalidRange' || err?.code === 'InvalidRange' || s3HttpStatus(error) === 416
  );
};

function toReadable(body: unknown): Readable | null {
  if (!body) return null;
  if (body instanceof Readable) return body;
  if (typeof (body as { transformToWebStream?: unknown }).transformToWebStream === 'function') {
    return Readable.fromWeb(
      (
        body as { transformToWebStream: () => Parameters<typeof Readable.fromWeb>[0] }
      ).transformToWebStream(),
    );
  }
  return typeof (body as NodeJS.ReadableStream).pipe === 'function' ? (body as Readable) : null;
}

/** Streams the S3 object image authorization granted; never reads the request path. */
export function createS3ImageHandler({ env, getClient }: S3ImageDeps): RequestHandler {
  return async (req, res, next) => {
    const access: S3ImageAccess | undefined = res.locals.s3Image;
    if (!access || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
    if ('status' in access) return void res.sendStatus(access.status);
    const bucket = env.AWS_BUCKET_NAME;
    const s3 = bucket ? getClient() : null;
    if (!s3 || !bucket) {
      logger.error('[s3Images] S3 client or bucket unavailable');
      return void res.sendStatus(502);
    }
    const rawIfNoneMatch = req.headers['if-none-match'];
    const ifNoneMatch =
      typeof rawIfNoneMatch === 'string' && rawIfNoneMatch.trim()
        ? rawIfNoneMatch.trim()
        : undefined;
    const rawRange = req.headers.range;
    const range =
      typeof rawRange === 'string' && SINGLE_BYTE_RANGE.test(rawRange.trim())
        ? rawRange.trim()
        : undefined;
    const setCacheHeaders = () => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Vary', 'Cookie, Authorization');
    };
    const setHeaders = (meta: { contentLength?: number; contentRange?: string; etag?: string }) => {
      res.setHeader('Content-Type', getInlineImageType(access.key) ?? 'application/octet-stream');
      setUploadedImageSecurityHeaders(res);
      setCacheHeaders();
      res.setHeader('Accept-Ranges', 'bytes');
      if (meta.etag) res.setHeader('ETag', meta.etag);
      if (meta.contentRange) res.setHeader('Content-Range', meta.contentRange);
      if (meta.contentLength != null) res.setHeader('Content-Length', meta.contentLength);
    };
    const controller = new AbortController();
    const onClose = () => !res.writableEnded && controller.abort();
    res.once('close', onClose);
    try {
      if (req.method === 'HEAD') {
        const head = await s3.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: access.key,
            ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
          }),
          { abortSignal: controller.signal },
        );
        res.off('close', onClose);
        if (controller.signal.aborted || res.destroyed) return;
        setHeaders({ contentLength: head.ContentLength, etag: head.ETag });
        return void res.end();
      }
      const data = await s3.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: access.key,
          ...(range ? { Range: range } : {}),
          ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
        }),
        { abortSignal: controller.signal },
      );
      const body = toReadable(data.Body);
      if (controller.signal.aborted || res.destroyed) {
        res.off('close', onClose);
        return void body?.destroy();
      }
      if (!body) {
        res.off('close', onClose);
        return next();
      }
      if (data.ContentRange || data.$metadata?.httpStatusCode === 206) {
        res.status(206);
      }
      setHeaders({
        contentLength: data.ContentLength,
        contentRange: data.ContentRange,
        etag: data.ETag,
      });
      pipeline(body, res, (error) => {
        res.off('close', onClose);
        if (error && !controller.signal.aborted && !res.writableFinished) {
          logger.warn('[s3Images] Image stream ended early', getSafeErrorMetadata(error));
        }
      });
    } catch (error) {
      res.off('close', onClose);
      if (controller.signal.aborted || res.destroyed) return;
      if (isS3NotModified(error)) {
        if (!res.headersSent) {
          setCacheHeaders();
          res.status(304).end();
        }
        return;
      }
      if (isS3InvalidRange(error)) {
        if (!res.headersSent) {
          setCacheHeaders();
          res.setHeader('Accept-Ranges', 'bytes');
          res.status(416).end();
        }
        return;
      }
      if (isS3NotFoundError(error)) return !res.headersSent ? next() : undefined;
      logger.error('[s3Images] Image read failed', getSafeErrorMetadata(error));
      if (!res.headersSent) res.sendStatus(502);
      else res.destroy();
    }
  };
}
