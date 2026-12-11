import { FileSources } from 'librechat-data-provider';
import type { TFile, TMessage } from 'librechat-data-provider';
import { stripAzureAvatarURL, stripAzureBlobURL } from './azure-url';

export type AzureResponseConfig = { endpoint?: string; privateAzure?: boolean };
type File = Partial<Pick<TFile, 'source' | 'filepath' | 'file_id'>>;
type Agent = { id?: string; avatar?: { source?: string; filepath?: string } | null };
type User = { id?: unknown; _id?: unknown; avatar?: unknown };

const privatePath = (kind: 'file' | 'user' | 'agent', id: unknown): string | undefined =>
  typeof id === 'string' && id.length > 0
    ? `/api/files/azure-private/${kind}/${encodeURIComponent(id)}${kind === 'file' ? '' : '/avatar'}`
    : undefined;

const userPath = (user: User): string | undefined =>
  privatePath('user', user.id ?? (user._id != null ? String(user._id) : undefined));

/** A private response requires both disabled public access and a SAS connection string. */
export function isPrivateAzureResponse(env: NodeJS.ProcessEnv): boolean {
  return (
    env.AZURE_STORAGE_PUBLIC_ACCESS?.toLowerCase() === 'false' &&
    (env.AZURE_STORAGE_CONNECTION_STRING ?? '')
      .split(';')
      .some((part) => part.startsWith('SharedAccessSignature='))
  );
}

const isFile = (value: unknown): value is File =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function sanitizeAzureUser<T extends User>(
  user: T,
  endpoint: string | undefined,
  privateAzure = false,
): T {
  if (!('avatar' in user)) return user;
  const avatar = user.avatar;
  if (typeof avatar !== 'string' || !endpoint || !isAzureURL(avatar, endpoint)) return user;
  const cleaned = privateAzure ? (userPath(user) ?? strip(avatar, true)) : strip(avatar, true);
  return cleaned === avatar ? user : { ...user, avatar: cleaned };
}

const strip = (value: string, avatar = false): string => {
  try {
    return avatar ? stripAzureAvatarURL(value) : stripAzureBlobURL(value);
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

/** Only Azure-sourced records are eligible; preserve stored records and other providers' URLs. */
export function sanitizeAzureFile<T extends File>(
  file: T,
  endpoint?: string,
  privateAzure = false,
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
  const path =
    privateAzure && endpoint && isAzureURL(file.filepath, endpoint)
      ? privatePath('file', file.file_id)
      : undefined;
  const filepath = path ?? strip(file.filepath);
  return filepath === file.filepath ? file : { ...file, filepath };
}

export function sanitizeAzureFiles<T extends File>(
  files: T[] | null | undefined,
  config: AzureResponseConfig = {},
): T[] | null | undefined {
  return (
    files?.map((file) => sanitizeAzureFile(file, config.endpoint, config.privateAzure)) ?? files
  );
}

/** Check both origin and container path to avoid touching third-party avatars. */
export function sanitizeAzureAvatar<T extends User>(
  user: T,
  endpoint: string | undefined,
  privateAzure = false,
): T {
  if (typeof user.avatar !== 'string' || !endpoint) {
    return user;
  }
  if (!isAzureURL(user.avatar, endpoint)) return user;
  const avatar = privateAzure
    ? (userPath(user) ?? strip(user.avatar, true))
    : strip(user.avatar, true);
  return avatar === user.avatar ? user : { ...user, avatar };
}

export function sanitizeAzureAgent<T extends Agent>(agent: T, config: AzureResponseConfig = {}): T {
  const avatar = agent.avatar;
  if (avatar?.source !== FileSources.azure_blob || typeof avatar.filepath !== 'string') {
    return agent;
  }
  const path =
    config.privateAzure && config.endpoint && isAzureURL(avatar.filepath, config.endpoint)
      ? privatePath('agent', agent.id)
      : undefined;
  const filepath = path ?? strip(avatar.filepath, true);
  return filepath === avatar.filepath ? agent : { ...agent, avatar: { ...avatar, filepath } };
}

export function sanitizeAzureAgents<T extends Agent>(
  agents: T[],
  config: AzureResponseConfig = {},
): T[] {
  return agents.map((agent) => sanitizeAzureAgent(agent, config));
}

export function sanitizeAzureMessages<
  T extends Partial<Pick<TMessage, 'files' | 'attachments' | 'content'>>,
>(messages: T[], endpoint?: string, privateAzure = false): T[] {
  return messages.map((message) => {
    const file = (entry: File): boolean =>
      isFile(entry) &&
      (entry.source === FileSources.azure_blob ||
        (entry.source == null &&
          endpoint != null &&
          typeof entry.filepath === 'string' &&
          isAzureURL(entry.filepath, endpoint)));
    const cleanFile = (entry: File): File =>
      isFile(entry) ? sanitizeAzureFile(entry, endpoint, privateAzure) : entry;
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
              return sanitizeAzureFile(file, endpoint, privateAzure);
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
