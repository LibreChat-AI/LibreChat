import { FileSources } from 'librechat-data-provider';
import type { TFile, TMessage } from 'librechat-data-provider';
import { stripAzureAvatarURL, stripAzureBlobURL } from './azure-url';

type File = Partial<Pick<TFile, 'source' | 'filepath'>>;
type Agent = { avatar?: { source?: string; filepath?: string } | null };
type User = { avatar?: unknown };

const strip = (value: string, avatar = false): string => {
  try {
    return avatar ? stripAzureAvatarURL(value) : stripAzureBlobURL(value);
  } catch {
    return value;
  }
};

/** Only Azure-sourced records are eligible; preserve stored records and other providers' URLs. */
export function sanitizeAzureFile<T extends File>(file: T): T {
  if (file.source !== FileSources.azure_blob || typeof file.filepath !== 'string') {
    return file;
  }
  const filepath = strip(file.filepath);
  return filepath === file.filepath ? file : { ...file, filepath };
}

export function sanitizeAzureFiles<T extends File>(
  files: T[] | null | undefined,
): T[] | null | undefined {
  return files?.map(sanitizeAzureFile) ?? files;
}

/** Check both origin and container path to avoid touching third-party avatars. */
export function sanitizeAzureAvatar<T extends User>(user: T, endpoint: string | undefined): T {
  if (typeof user.avatar !== 'string' || !endpoint) {
    return user;
  }
  let url: URL;
  let base: URL;
  try {
    url = new URL(user.avatar);
    base = new URL(endpoint);
  } catch {
    return user;
  }
  if (
    url.protocol !== base.protocol ||
    url.host !== base.host ||
    !url.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`)
  ) {
    return user;
  }
  const avatar = strip(user.avatar, true);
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

export function sanitizeAzureMessages<T extends Partial<Pick<TMessage, 'files' | 'attachments'>>>(
  messages: T[],
): T[] {
  return messages.map((message) => {
    if (
      !message.files?.some((file) => 'source' in file && file.source === FileSources.azure_blob) &&
      !message.attachments?.some(
        (file) => 'source' in file && file.source === FileSources.azure_blob,
      )
    )
      return message;
    return {
      ...message,
      ...(message.files && { files: message.files.map(sanitizeAzureFile) }),
      ...(message.attachments && { attachments: message.attachments.map(sanitizeAzureFile) }),
    };
  });
}

/** Azure uses a connection-string BlobEndpoint or the account's default service endpoint. */
export function getAzureResponseEndpoint(env: {
  AZURE_STORAGE_CONNECTION_STRING?: string;
  AZURE_STORAGE_ACCOUNT_NAME?: string;
  AZURE_CONTAINER_NAME?: string;
}): string | undefined {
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
