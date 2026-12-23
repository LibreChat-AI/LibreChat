import type { IntegrationProviderAccount } from 'librechat-data-provider';
import type { PullRequestFetch } from '~/pulls/shared';
import type { GitHubIntegration } from './settings';
import { pullRequestGrants, oauthEndpoints } from '~/pulls/oauth';
import { fetchWithSecret, isRecord } from '~/pulls/shared';
import { gitHubApiBase } from '~/pulls/github';

const USER_AGENT = 'LibreChat-Integrations';
const MAX_TOKEN_LENGTH = 8_192;

/** The provider refused the code or refresh token itself, as opposed to being unreachable. */
export class GrantRejectedError extends Error {
  constructor() {
    super('The provider rejected the grant');
    this.name = 'GrantRejectedError';
  }
}

/** The provider no longer accepts the access token (401). */
export class TokenRejectedError extends Error {
  constructor() {
    super('The provider rejected the access token');
    this.name = 'TokenRejectedError';
  }
}

export interface IssuedGrant {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds; absent for a token that does not expire (OAuth App). */
  accessExpiresAt?: number;
  /** What the token response says was granted; `null` when it did not say. */
  scopes: string[] | null;
}

const isToken = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_TOKEN_LENGTH;

/** GitHub lists scopes comma separated in the token response and `X-OAuth-Scopes`. */
export const parseScopes = (value: unknown): string[] | null =>
  typeof value === 'string' ? Array.from(new Set(value.split(/[\s,]+/).filter(Boolean))) : null;

const signal = (gh: GitHubIntegration) => AbortSignal.timeout(gh.requestSeconds * 1000);

/** Exchanges a code or refresh token at `https://<host>/login/oauth/access_token`. */
export async function requestGitHubGrant(
  fetchFn: PullRequestFetch,
  gh: GitHubIntegration,
  form: Record<string, string>,
  now: number,
): Promise<IssuedGrant> {
  const body = new URLSearchParams({
    ...form,
    client_id: gh.clientId,
    client_secret: gh.clientSecret,
  });
  const response = await fetchWithSecret(fetchFn, oauthEndpoints('github', gh.host).token, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
    },
    body: body.toString(),
    signal: signal(gh),
  });
  const parsed: unknown = await response.json().catch(() => null);
  const error = isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : undefined;
  /** GitHub answers a refused code or refresh token with 200 and an `error` field. */
  if (response.status < 500 && error != null && pullRequestGrants.refusals.has(error)) {
    throw new GrantRejectedError();
  }
  if (!response.ok || error != null || !isRecord(parsed) || !isToken(parsed.access_token)) {
    throw new Error(`Token endpoint answered ${response.status}`);
  }
  const expiresIn = parsed.expires_in;
  return {
    accessToken: parsed.access_token,
    ...(isToken(parsed.refresh_token) ? { refreshToken: parsed.refresh_token } : {}),
    ...(typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
      ? { accessExpiresAt: now + expiresIn * 1000 }
      : {}),
    scopes: parseScopes(parsed.scope),
  };
}

/** The signed-in GitHub user, and the OAuth scopes the token holds when GitHub lists them. */
export async function fetchGitHubProfile(
  fetchFn: PullRequestFetch,
  gh: Pick<GitHubIntegration, 'host' | 'requestSeconds'>,
  accessToken: string,
): Promise<{ account: IntegrationProviderAccount; scopes: string[] | null }> {
  const response = await fetchFn(`${gitHubApiBase(gh.host)}/user`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': USER_AGENT,
    },
    signal: AbortSignal.timeout(gh.requestSeconds * 1000),
  });
  if (response.status === 401) throw new TokenRejectedError();
  const user: unknown = await response.json().catch(() => null);
  const id = isRecord(user) ? user.id : undefined;
  if (!response.ok || !isRecord(user) || (typeof id !== 'number' && typeof id !== 'string')) {
    throw new Error(`GitHub user lookup answered ${response.status}`);
  }
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.slice(0, 256) : undefined);
  const fields = { login: text(user.login), name: text(user.name), avatar: text(user.avatar_url) };
  return {
    account: {
      id: String(id),
      ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null)),
    },
    scopes: parseScopes(response.headers.get('x-oauth-scopes')),
  };
}

/** `DELETE /applications/{client_id}/grant`: revokes every token of this client for the user.
 *  True on 204, and on 404 (already gone). */
export async function revokeGitHubGrant(
  fetchFn: PullRequestFetch,
  gh: GitHubIntegration,
  accessToken: string,
): Promise<boolean> {
  const basic = Buffer.from(`${gh.clientId}:${gh.clientSecret}`).toString('base64');
  const response = await fetchWithSecret(
    fetchFn,
    `${gitHubApiBase(gh.host)}/applications/${encodeURIComponent(gh.clientId)}/grant`,
    {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: signal(gh),
    },
  );
  return response.status === 204 || response.status === 404;
}
