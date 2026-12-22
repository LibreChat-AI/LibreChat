import { FileSources } from 'librechat-data-provider';
import type { TFile, TMessage } from 'librechat-data-provider';
import { stripAzureAvatarURL, stripAzureBlobURL } from './azure-url';
import { isAzureImage, isPrivateAzureRead } from './azure-images';

type File = Partial<Pick<TFile, 'source' | 'filepath'>>;
type Agent = { avatar?: { source?: string; filepath?: string } | null };
type User = { avatar?: unknown };

const isFile = (value: unknown): value is File =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function sanitizeAzureUser<T extends object>(user: T, endpoint: string | undefined): T {
  if (!('avatar' in user)) return user;
  const avatar = user.avatar;
  if (typeof avatar !== 'string' || !endpoint || !isAzureURL(avatar, endpoint)) return user;
  const cleaned = strip(avatar, true, endpoint);
  return cleaned === avatar ? user : { ...user, avatar: cleaned };
}

/** Points a private container's image at the app's authorized `/images` route. */
const toImagePath = (value: string, avatar: boolean, base?: string): string | undefined => {
  const endpoint = isPrivateAzureRead(process.env)
    ? (base ?? getAzureResponseEndpoint(process.env))
    : undefined;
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

const strip = (value: string, avatar = false, endpoint?: string): string => {
  try {
    return (
      toImagePath(value, avatar, endpoint) ??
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

function replaceAzureLink(key: string, value: unknown): unknown {
  return typeof value === 'string' && LINK_KEYS.has(key) ? toClientImageURL(value) : value;
}

/** The link a browser can load for an image; any other value comes back unchanged. */
export function toClientImageURL(value: string): string {
  try {
    return toImagePath(value, true) ?? value;
  } catch {
    return value;
  }
}

/**
 * The `JSON.stringify` replacer for what the app sends to browsers. It gives a private container's
 * images their `/images` route wherever they appear (messages, attachments, avatars), and leaves
 * the serialized records alone, since the server still reads blobs by their stored URL.
 */
export function getAzureReplacer(): ((key: string, value: unknown) => unknown) | undefined {
  return isPrivateAzureRead(process.env) ? replaceAzureLink : undefined;
}

/** Only Azure-sourced records are eligible; preserve stored records and other providers' URLs. */
export function sanitizeAzureFile<T extends File>(file: T, endpoint?: string): T {
  if (typeof file.filepath !== 'string') {
    return file;
  }
  if (
    file.source !== FileSources.azure_blob &&
    !(file.source == null && endpoint && isAzureURL(file.filepath, endpoint))
  ) {
    return file;
  }
  const filepath = strip(file.filepath, false, endpoint);
  return filepath === file.filepath ? file : { ...file, filepath };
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
