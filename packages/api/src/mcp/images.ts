import type { TMCPForwardUploadedImages } from 'librechat-data-provider';
import type { ServerRequest, StrategyFunctions } from '~/types';
import {
  getFileStream,
  AttachmentSizeError,
  AttachmentObjectNotFoundError,
} from '~/files/encode/utils';
import { sniffImageMimeType } from '~/files/mime';

const DEFAULT_ARGUMENT = 'images';
const DEFAULT_MAX_IMAGES = 5;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** Enough base64 to decode the 12 bytes `sniffImageMimeType` reads. */
const SNIFF_CHARS = 16;
const REMOTE_OR_INLINE = /^(?:data:|https?:\/\/)/i;

export type UploadedImageErrorCode = 'not_found' | 'too_large' | 'unsupported' | 'read_failed';

const messages: Record<UploadedImageErrorCode, string> = {
  not_found: 'An attached image is no longer available. Upload it again and retry.',
  too_large: 'An attached image is too large to send to this tool.',
  unsupported: 'An attached file is not a supported image.',
  read_failed: 'An attached image could not be read. Try again or upload it again.',
};

/** Fixed, user-safe messages: storage error text never reaches the model or the client. */
export class UploadedImageError extends Error {
  constructor(readonly code: UploadedImageErrorCode) {
    super(messages[code]);
    this.name = 'UploadedImageError';
  }
}

export interface UploadedImageFile {
  file_id: string;
  filename: string;
  filepath: string;
  storageKey?: string | null;
  source?: string;
  type: string;
  height?: number;
  width?: number;
}

/** Storage access supplied by the caller; this module never touches the database or a provider SDK. */
export interface UploadedImageSource {
  /** Image records among `ids` that `userId` owns. */
  find: (ids: string[], userId: string) => Promise<UploadedImageFile[]>;
  /** Base64 content of the stored object, read up to `maxBytes`. */
  read: (file: UploadedImageFile, maxBytes: number) => Promise<string>;
}

export interface UploadedImageConfig {
  argument: string;
  maxImages: number;
  maxBytes: number;
}

export interface UploadedImageRequestFile {
  file_id?: string;
  type?: string;
}

/** Resolves a server's `forwardUploadedImages` setting; `undefined` means the feature is off. */
export function normalizeUploadedImageConfig(
  setting: TMCPForwardUploadedImages | undefined,
): UploadedImageConfig | undefined {
  if (!setting) {
    return undefined;
  }
  const options = setting === true ? {} : setting;
  return {
    argument: options.argument ?? DEFAULT_ARGUMENT,
    maxImages: options.maxImages ?? DEFAULT_MAX_IMAGES,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  };
}

type Shape = 'array' | 'string';

function parameterShape(
  schema: Record<string, unknown> | undefined,
  name: string,
): Shape | undefined {
  const properties = schema?.properties as Record<string, Record<string, unknown>> | undefined;
  const property = properties?.[name];
  const variants = [property, ...((property?.anyOf as Array<Record<string, unknown>>) ?? [])];
  for (const variant of variants) {
    if (variant?.type === 'array' && (variant.items as { type?: string })?.type === 'string') {
      return 'array';
    }
  }
  return variants.some((variant) => variant?.type === 'string') ? 'string' : undefined;
}

/** The model wrote nothing usable (absent, empty, or a bare filename): only real URLs are kept. */
function needsImages(current: unknown): boolean {
  const items = Array.isArray(current) ? current : [current];
  return !items.some((item) => typeof item === 'string' && REMOTE_OR_INLINE.test(item));
}

async function load(
  file: UploadedImageFile,
  { read }: UploadedImageSource,
  maxBytes: number,
): Promise<string> {
  let content: string;
  try {
    content = await read(file, maxBytes);
  } catch (error) {
    throw error instanceof UploadedImageError ? error : new UploadedImageError('read_failed');
  }
  const mime = sniffImageMimeType(Buffer.from(content.slice(0, SNIFF_CHARS), 'base64'));
  if (!mime) {
    throw new UploadedImageError('unsupported');
  }
  return `data:${mime};base64,${content}`;
}

/**
 * Fills the tool's image parameter with the images attached to the current request, as data URIs.
 * Returns `args` itself when nothing applies and a new object otherwise, so the arguments the
 * model wrote (which are persisted in history) never gain multi-megabyte payloads.
 * Throws {@link UploadedImageError} rather than calling the tool without an image the user attached.
 */
export async function resolveUploadedImageArgs({
  args,
  schema,
  config,
  files,
  userId,
  source,
}: {
  args: Record<string, unknown>;
  schema: Record<string, unknown> | undefined;
  config: UploadedImageConfig;
  files: readonly UploadedImageRequestFile[] | undefined;
  userId: string;
  source: UploadedImageSource;
}): Promise<Record<string, unknown>> {
  const { argument, maxImages, maxBytes } = config;
  const shape = parameterShape(schema, argument);
  const ids = (files ?? [])
    .filter((file) => file.file_id && file.type?.startsWith('image/'))
    .map((file) => file.file_id as string)
    .slice(0, maxImages);
  if (!shape || ids.length === 0 || !needsImages(args[argument])) {
    return args;
  }

  const found = await source.find(ids, userId);
  const byId = new Map(found.map((file) => [file.file_id, file]));
  const ordered = ids.map((id) => {
    const file = byId.get(id);
    if (!file) {
      throw new UploadedImageError('not_found');
    }
    return file;
  });
  const uris = await Promise.all(ordered.map((file) => load(file, source, maxBytes)));
  return { ...args, [argument]: shape === 'array' ? uris : uris[0] };
}

/** Builds the storage access `resolveUploadedImageArgs` needs from the app's own lookups. */
export function createUploadedImageSource({
  getFiles,
  getStrategyFunctions,
  getConfig,
}: {
  getFiles: (query: {
    user: string;
    file_id: { $in: string[] };
  }) => Promise<UploadedImageFile[] | null | undefined>;
  getStrategyFunctions: (source: string) => StrategyFunctions;
  /** Resolved lazily: only a call that forwards images pays for the config lookup. */
  getConfig: () => Promise<ServerRequest['config']>;
}): UploadedImageSource {
  return {
    async find(ids, userId) {
      const files = await getFiles({ user: userId, file_id: { $in: ids } });
      return (files ?? []).filter((file) => file.type?.startsWith('image/'));
    },
    async read(file, maxBytes) {
      const req = { config: await getConfig() } as ServerRequest;
      try {
        const result = await getFileStream(
          req,
          file,
          {},
          getStrategyFunctions,
          undefined,
          maxBytes,
        );
        if (!result) {
          throw new UploadedImageError('read_failed');
        }
        return result.content;
      } catch (error) {
        if (error instanceof AttachmentSizeError) {
          throw new UploadedImageError('too_large');
        }
        if (error instanceof AttachmentObjectNotFoundError) {
          throw new UploadedImageError('not_found');
        }
        throw error;
      }
    },
  };
}
