import { FileSources } from 'librechat-data-provider';
import type { TFile, TMessage } from 'librechat-data-provider';
import { getS3ImageBases, toS3ImagePath, toS3ImagePathFromBases } from './s3-images';
import { stripAzureAvatarURL, stripAzureBlobURL } from './azure-url';
import { isAzureImage, isPrivateAzureRead } from './azure-images';

type File = Partial<Pick<TFile, 'source' | 'filepath'>>;
type Agent = { avatar?: { source?: string; filepath?: string } | null };
type User = { avatar?: unknown };
type Replacer = (key: string, value: unknown) => unknown;

const isFile = (value: unknown): value is File =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function sanitizeAzureUser<T extends object>(user: T, endpoint: string | undefined): T {
  if (!('avatar' in user)) return user;
  const avatar = user.avatar;
  if (typeof avatar !== 'string' || !endpoint || !isAzureURL(avatar, endpoint)) return user;
  const cleaned = strip(avatar, true, endpoint);
  return cleaned === avatar ? user : { ...user, avatar: cleaned };
}

/** The container URL whose images only the app's `/images` route can read. */
const getPrivateEndpoint = (env: NodeJS.ProcessEnv, endpoint?: string): string | undefined =>
  isPrivateAzureRead(env) ? (endpoint ?? getAzureResponseEndpoint(env)) : undefined;

/** Points an image of the private container at `endpoint` at the authorized `/images` route. */
const toImagePath = (value: string, avatar: boolean, endpoint?: string): string | undefined => {
  if (!endpoint || !isAzureURL(value, endpoint)) {
    return undefined;
  }
  const name = new URL(value).pathname.slice(new URL(endpoint).pathname.length);
  const [folder, owner = '', encoded = '', ...rest] = name.split('/');
  const file = decodeURIComponent(encoded);
  if (rest.length > 0 || !isAzureImage(folder, owner, file)) {
    return undefined;
  }
  const path = `/images/${owner}/${encodeURIComponent(file)}`;
  return avatar ? `${path}${new URL(stripAzureAvatarURL(value)).search}` : path;
};

const strip = (
  value: string,
  avatar = false,
  endpoint?: string,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  try {
    return (
      toImagePath(value, avatar, getPrivateEndpoint(env, endpoint)) ??
      (avatar ? stripAzureAvatarURL(value) : stripAzureBlobURL(value))
    );
  } catch {
    return value;
  }
};

const isAzureURL = (value: string, endpoint: string): boolean => {
  try {
    const url = new URL(value);
    const base = new URL(endpoint);
    return (
      url.origin === base.origin && url.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`)
    );
  } catch {
    return false;
  }
};

/** The response fields that hold an image a browser loads. */
const LINK_KEYS = new Set(['avatar', 'avatarUrl', 'filepath', 'iconURL', 'preview']);

const toLink = (
  value: string,
  endpoint: string | undefined,
  s3Bases: readonly URL[] = [],
): string => {
  try {
    return toImagePath(value, true, endpoint) ?? toS3ImagePathFromBases(value, s3Bases) ?? value;
  } catch {
    return value;
  }
};

/** The link a browser can load for an image; any other value comes back unchanged. */
export function toClientImageURL(value: string, env: NodeJS.ProcessEnv): string {
  return toLink(value, getPrivateEndpoint(env), getS3ImageBases(env));
}

/**
 * Builds the app's `json replacer` setting. It gives private Azure and S3 images their `/images`
 * route wherever a response names them (messages, attachments, files, avatars), while leaving
 * stored records untouched so the server still reads objects by their stored key or URL.
 */
export function createImageReplacer(env: NodeJS.ProcessEnv): Replacer | undefined {
  const endpoint = getPrivateEndpoint(env);
  const s3Bases = getS3ImageBases(env);
  if (!endpoint && s3Bases.length === 0) return undefined;
  return (key, value) =>
    typeof value === 'string' && LINK_KEYS.has(key) ? toLink(value, endpoint, s3Bases) : value;
}

/** Builds a `json replacer` for private Azure containers alone. */
export function createAzureReplacer(env: NodeJS.ProcessEnv): Replacer | undefined {
  const endpoint = getPrivateEndpoint(env);
  if (!endpoint) return undefined;
  return (key, value) =>
    typeof value === 'string' && LINK_KEYS.has(key) ? toLink(value, endpoint) : value;
}

/** The app's `json replacer`, so an event stream serializes records the way `res.json` does. */
export function getReplacer(res: {
  app?: { get?: (name: string) => unknown };
}): Replacer | undefined {
  const replacer = res.app?.get?.('json replacer');
  return typeof replacer === 'function' ? (replacer as Replacer) : undefined;
}

/** Only Azure-sourced records are eligible; preserve stored records and other providers' URLs. */
export function sanitizeAzureFile<T extends File>(
  file: T,
  endpoint?: string,
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (typeof file.filepath !== 'string') {
    return file;
  }
  if (
    file.source !== FileSources.azure_blob &&
    !(file.source == null && endpoint && isAzureURL(file.filepath, endpoint))
  ) {
    return file;
  }
  const filepath = strip(file.filepath, false, endpoint, env);
  return filepath === file.filepath ? file : { ...file, filepath };
}

/** Rewrites private Azure and S3 image filepaths for non-`res.json` serializers. */
export function sanitizeClientFile<T extends File>(file: T, env: NodeJS.ProcessEnv): T {
  const sanitized = sanitizeAzureFile(file, undefined, env);
  if (sanitized.source !== FileSources.s3 || typeof sanitized.filepath !== 'string') {
    return sanitized;
  }
  const filepath = toS3ImagePath(sanitized.filepath, env) ?? sanitized.filepath;
  return filepath === sanitized.filepath ? sanitized : { ...sanitized, filepath };
}

export function sanitizeAzureFiles<T extends File>(
  files: T[] | null | undefined,
): T[] | null | undefined {
  return files?.map((file) => sanitizeAzureFile(file)) ?? files;
}

/** Check both origin and container path to avoid touching third-party avatars. */
export function sanitizeAzureAvatar<T extends User>(user: T, endpoint: string | undefined): T {
  if (typeof user.avatar !== 'string' || !endpoint) {
    return user;
  }
  if (!isAzureURL(user.avatar, endpoint)) return user;
  const avatar = strip(user.avatar, true, endpoint);
  return avatar === user.avatar ? user : { ...user, avatar };
}

export function sanitizeAzureAgent<T extends Agent>(agent: T): T {
  const avatar = agent.avatar;
  if (avatar?.source !== FileSources.azure_blob || typeof avatar.filepath !== 'string') {
    return agent;
  }
  const filepath = strip(avatar.filepath, true);
  return filepath === avatar.filepath ? agent : { ...agent, avatar: { ...avatar, filepath } };
}

export function sanitizeAzureAgents<T extends Agent>(agents: T[]): T[] {
  return agents.map(sanitizeAzureAgent);
}

export function sanitizeAzureMessages<
  T extends Partial<Pick<TMessage, 'files' | 'attachments' | 'content'>>,
>(messages: T[], endpoint?: string): T[] {
  return messages.map((message) => {
    const file = (entry: File): boolean =>
      isFile(entry) &&
      (entry.source === FileSources.azure_blob ||
        (entry.source == null &&
          endpoint != null &&
          typeof entry.filepath === 'string' &&
          isAzureURL(entry.filepath, endpoint)));
    const cleanFile = (entry: File): File =>
      isFile(entry) ? sanitizeAzureFile(entry, endpoint) : entry;
    const parts = Array.isArray(message.content) ? message.content : undefined;
    const embedded = parts?.some(
      (part) =>
        part != null &&
        typeof part === 'object' &&
        'files' in part &&
        Array.isArray(part.files) &&
        part.files.some((file) => typeof file?.filepath === 'string'),
    );
    if (!message.files?.some(file) && !message.attachments?.some(file) && !embedded) return message;
    return {
      ...message,
      ...(message.files && { files: message.files.map(cleanFile) }),
      ...(message.attachments && { attachments: message.attachments.map(cleanFile) }),
      ...(parts && {
        content: parts.map((part) => {
          if (
            part == null ||
            typeof part !== 'object' ||
            !('files' in part) ||
            !Array.isArray(part.files)
          )
            return part;
          return {
            ...part,
            files: part.files.map((file) => {
              if (!isFile(file) || typeof file.filepath !== 'string') return file;
              return sanitizeAzureFile(file, endpoint);
            }),
          };
        }),
      }),
    };
  });
}

/** Azure uses a connection-string BlobEndpoint or the account's default service endpoint. */
export function getAzureResponseEndpoint(env: NodeJS.ProcessEnv): string | undefined {
  const options = Object.fromEntries(
    (env.AZURE_STORAGE_CONNECTION_STRING ?? '')
      .split(';')
      .filter((part) => part.includes('='))
      .map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]),
  );
  const account = options.AccountName || env.AZURE_STORAGE_ACCOUNT_NAME;
  const service = options.BlobEndpoint || (account && `https://${account}.blob.core.windows.net`);
  if (!service) return undefined;
  try {
    return new URL(
      `${env.AZURE_CONTAINER_NAME || 'files'}/`,
      service.endsWith('/') ? service : `${service}/`,
    ).href;
  } catch {
    return undefined;
  }
}
