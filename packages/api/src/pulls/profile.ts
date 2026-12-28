import type { TPullRequestAccount } from 'librechat-data-provider';
import type { PullRequestOAuthConfig } from './settings';
import type { PullRequestFetch } from './shared';
import { fetchWithSecret, isRecord } from './shared';
import { gitHubApiBase } from './github';

const MAX_NAME_LENGTH = 256;
const MAX_URL_LENGTH = 2_048;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_NAME_LENGTH) : undefined;

/** The address ends up in an `img` of the page, so only an https one is kept. */
function picture(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH || !URL.canParse(value)) {
    return undefined;
  }
  return new URL(value).protocol === 'https:' ? value : undefined;
}

/** Where each provider answers who a token belongs to. */
function profileUrl({ provider, host }: PullRequestOAuthConfig): string {
  if (provider === 'gitlab') return `https://${host}/api/v4/user`;
  if (provider === 'bitbucket') return 'https://api.bitbucket.org/2.0/user';
  return `${gitHubApiBase(host)}/user`;
}

/** The login, name and picture address in a provider's answer, and nothing else of it. */
export function parseProfile(
  provider: PullRequestOAuthConfig['provider'],
  user: Record<string, unknown>,
): TPullRequestAccount {
  let fields = { login: text(user.login), name: text(user.name), avatar: picture(user.avatar_url) };
  if (provider === 'gitlab') {
    fields = { ...fields, login: text(user.username) };
  }
  if (provider === 'bitbucket') {
    const links = isRecord(user.links) ? user.links : {};
    const avatar = isRecord(links.avatar) ? links.avatar.href : undefined;
    fields = {
      login: text(user.nickname),
      name: text(user.display_name),
      avatar: picture(avatar),
    };
  }
  return {
    ...(fields.login != null ? { login: fields.login } : {}),
    ...(fields.name != null ? { name: fields.name } : {}),
    ...(fields.avatar != null ? { avatar: fields.avatar } : {}),
  };
}

/** Asks the provider once who `accessToken` belongs to; null when it does not say. */
export async function fetchProfile(
  fetchFn: PullRequestFetch,
  config: PullRequestOAuthConfig,
  accessToken: string,
  timeoutMs: number,
): Promise<TPullRequestAccount | null> {
  const response = await fetchWithSecret(fetchFn, profileUrl(config), {
    headers: {
      Accept: config.provider === 'github' ? 'application/vnd.github+json' : 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'LibreChat-Pull-Requests',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return null;
  const user: unknown = await response.json().catch(() => null);
  if (!isRecord(user)) return null;
  const account = parseProfile(config.provider, user);
  return account.login != null || account.name != null ? account : null;
}
