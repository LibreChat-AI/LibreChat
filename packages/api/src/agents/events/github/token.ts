import { logger } from '@librechat/data-schemas';
import type { ConnectionHookNeed } from 'librechat-data-provider';
import type { PullRequestFetch } from '~/pulls/shared';
import type { Reply, Refusal } from '../provider';
import { gitHubApiBase, gitHubRateLimit } from '~/pulls/github';
import { isPathSegment, isRecord } from '~/pulls/shared';
import { GitHubError } from './app';
import { isId } from '../item';

/** A repository's or an organization's name segment as GitHub spells one. */
const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
/** A login, which is what a write-access question names. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
/** Webhooks listed per page, the most GitHub gives. */
const PAGE = 100;
/**
 * Pages of webhooks read at most for one target when none is configured
 * (`connections.hookPages`); past it the rest are not seen, and it is logged.
 */
export const DEFAULT_HOOK_PAGES = 10;

/**
 * A refusal about webhooks, with what the token lacks where GitHub said: the same as `Reply`
 * otherwise.
 */
export type HookReply<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: Refusal; retryAfterMs?: number; need?: ConnectionHookNeed } };

/**
 * What a token lacks to manage a target's webhooks, from the headers GitHub sends with a 403 or
 * 404: `X-Accepted-GitHub-Permissions` for a fine-grained token (`repository_hooks=read`), and
 * `X-Accepted-OAuth-Scopes` (with the token's own `X-OAuth-Scopes`) for a classic one. Only
 * these known names are kept: nothing else of GitHub's answer goes on.
 */
export function hookNeed(
  headers: Pick<Headers, 'get'>,
  organization: boolean,
): ConnectionHookNeed | undefined {
  const permissions = headers.get('x-accepted-github-permissions');
  if (permissions != null) {
    const names = permissions.split(/[;,]/).map((entry) => entry.split('=')[0].trim());
    if (names.includes('organization_hooks')) return 'organization_hooks';
    if (names.includes('repository_hooks')) return 'repository_hooks';
    return undefined;
  }
  const accepted = headers.get('x-accepted-oauth-scopes');
  if (accepted == null && headers.get('x-oauth-scopes') == null) return undefined;
  const scopes = (accepted ?? '').split(',').map((scope) => scope.trim());
  if (scopes.includes('admin:org_hook')) return 'admin:org_hook';
  if (scopes.includes('admin:repo_hook')) return 'admin:repo_hook';
  // A classic token's answer that names no hook scope: the one its target needs.
  return organization ? 'admin:org_hook' : 'admin:repo_hook';
}

/** The account a token belongs to, as GitHub names it. */
export interface TokenAccount {
  id: string;
  login: string;
}

/** A repository a token can read: its id, its name as GitHub spells it, and its page. */
export interface TokenRepository {
  id: number;
  name: string;
  url?: string;
}

/** A pull request or an issue, by its repository's name or GitHub's numeric id of it. */
export interface TokenItem {
  repo: string | number;
  number: number;
}

/** A pull request or an issue as a token reads it. */
export interface TokenItemFound {
  /** Its page, which says which of the two it is and where it is now. */
  url: string;
}

/** One webhook GitHub holds on a repository or an organization. */
export interface ListedHook {
  id: number;
  url: string;
  events: string[];
  /** Whether GitHub delivers through it; someone can turn one off there. */
  active: boolean;
}

/** What a webhook is made or changed to deliver, and where. Never logged. */
export interface HookSpec {
  url: string;
  secret: string;
  events: string[];
}

export interface TokenClientConfig {
  /** The GitHub host the token belongs to: `github.com`, a `*.ghe.com` tenant or a GHES host. */
  host: string;
  timeoutMs: number;
  /** Most pages of webhooks read for one target; `DEFAULT_HOOK_PAGES` when absent. */
  pages?: number;
}

/**
 * A repository (`owner/name`) or an organization (`owner`) as one segment pair or one segment,
 * or `null` when it is neither. A target is only ever built into a path from this.
 */
export function readTarget(target: string): { owner: string; name?: string } | null {
  const [owner, name, extra] = target.split('/');
  if (extra != null || owner == null || !SEGMENT.test(owner) || !isPathSegment(owner)) return null;
  if (name == null) return { owner };
  return SEGMENT.test(name) && isPathSegment(name) ? { owner, name } : null;
}

/**
 * GitHub as one account's own token can ask it: who the account is, what it can read and
 * administer, who may write to a repository, and the repository and organization webhooks it
 * manages. Only the decision leaves here: a refusal by its code, an outage as a `GitHubError`
 * by its code and status. Never a response body, a header or the token.
 */
export function createTokenClient(
  config: TokenClientConfig,
  deps: { fetch: PullRequestFetch },
): {
  account: (token: string) => Promise<Reply<TokenAccount>>;
  repository: (token: string, repo: string) => Promise<Reply<TokenRepository>>;
  item: (token: string, target: TokenItem) => Promise<Reply<TokenItemFound>>;
  writes: (token: string, repo: string, login: string) => Promise<Reply<boolean>>;
  hooks: (token: string, target: string) => Promise<HookReply<ListedHook[]>>;
  create: (token: string, target: string, spec: HookSpec) => Promise<HookReply<number>>;
  update: (token: string, target: string, id: number, spec: HookSpec) => Promise<HookReply<true>>;
  remove: (token: string, target: string, id: number) => Promise<HookReply<true>>;
} {
  const api = gitHubApiBase(config.host);
  const pages = config.pages ?? DEFAULT_HOOK_PAGES;

  async function request(
    token: string,
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
  ): Promise<Response> {
    const signal = AbortSignal.timeout(config.timeoutMs);
    try {
      return await deps.fetch(`${api}${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'LibreChat-Agent-Events',
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal,
      });
    } catch {
      throw new GitHubError(signal.aborted ? 'timeout' : 'network');
    }
  }

  /**
   * A response that is not what was asked for, as a refusal where it is one: the token refused
   * (`credential`), a limit (`limited`), not allowed (`forbidden`) or not there (`missing`). A
   * server error or anything else is an outage, thrown.
   */
  async function refused<T>(response: Response): Promise<Reply<T>> {
    const limited = await gitHubRateLimit(response);
    await response.body?.cancel().catch(() => undefined);
    if (limited != null) {
      return {
        ok: false,
        error: { code: 'limited', ...(limited.waitMs != null && { retryAfterMs: limited.waitMs }) },
      };
    }
    if (response.status === 401) return { ok: false, error: { code: 'credential' } };
    if (response.status === 403) return { ok: false, error: { code: 'forbidden' } };
    if (response.status === 404) return { ok: false, error: { code: 'missing' } };
    throw new GitHubError('upstream', response.status);
  }

  /** A refusal about a target's webhooks, with what the token lacks there where GitHub said. */
  async function hookRefused<T>(response: Response, target: string): Promise<HookReply<T>> {
    const answer = await refused<T>(response);
    if (answer.ok || (answer.error.code !== 'forbidden' && answer.error.code !== 'missing')) {
      return answer;
    }
    const need = hookNeed(response.headers, readTarget(target)?.name == null);
    return need == null ? answer : { ok: false, error: { ...answer.error, need } };
  }

  async function json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new GitHubError('upstream', response.status);
    }
  }

  /** A target's webhooks collection, or `null` when the target does not read as one. */
  function base(target: string): string | null {
    const read = readTarget(target);
    if (read == null) return null;
    const owner = encodeURIComponent(read.owner);
    return read.name == null
      ? `/orgs/${owner}/hooks`
      : `/repos/${owner}/${encodeURIComponent(read.name)}/hooks`;
  }

  const body = (spec: HookSpec) => ({
    active: true,
    events: spec.events,
    config: { url: spec.url, content_type: 'json', secret: spec.secret, insecure_ssl: '0' },
  });

  const missing = { ok: false, error: { code: 'missing' } } as const;

  /** A repository's path by name or by id, or `null` when the name does not read as one. */
  function repositoryPath(repo: string | number): string | null {
    if (typeof repo === 'number') return isId(repo) ? `/repositories/${repo}` : null;
    const read = readTarget(repo);
    return read?.name == null
      ? null
      : `/repos/${encodeURIComponent(read.owner)}/${encodeURIComponent(read.name)}`;
  }

  return {
    async account(token) {
      const response = await request(token, '/user');
      if (!response.ok) return refused(response);
      const user = await json(response);
      if (!isRecord(user) || !isId(user.id) || typeof user.login !== 'string') {
        throw new GitHubError('upstream', response.status);
      }
      return { ok: true, value: { id: String(user.id), login: user.login } };
    },

    async repository(token, repo) {
      const read = readTarget(repo);
      if (read?.name == null) return missing;
      const response = await request(
        token,
        `/repos/${encodeURIComponent(read.owner)}/${encodeURIComponent(read.name)}`,
      );
      if (!response.ok) return refused(response);
      const found = await json(response);
      if (!isRecord(found) || !isId(found.id) || typeof found.full_name !== 'string') {
        throw new GitHubError('upstream', response.status);
      }
      return {
        ok: true,
        value: {
          id: found.id,
          name: found.full_name,
          ...(typeof found.html_url === 'string' && { url: found.html_url }),
        },
      };
    },

    async item(token, { repo, number }) {
      const path = repositoryPath(repo);
      if (path == null || !isId(number)) return missing;
      // GitHub answers for a pull request here too, with that pull request's page.
      const response = await request(token, `${path}/issues/${number}`);
      // Deleted for good, which is as gone as one that was never there.
      if (response.status === 410) {
        await response.body?.cancel().catch(() => undefined);
        return missing;
      }
      if (!response.ok) return refused(response);
      const found = await json(response);
      if (!isRecord(found) || typeof found.html_url !== 'string') {
        throw new GitHubError('upstream', response.status);
      }
      return { ok: true, value: { url: found.html_url } };
    },

    async writes(token, repo, login) {
      const read = readTarget(repo);
      if (read?.name == null || !LOGIN.test(login)) return missing;
      const response = await request(
        token,
        `/repos/${encodeURIComponent(read.owner)}/${encodeURIComponent(read.name)}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      if (!response.ok) return refused(response);
      const found = await json(response);
      const permission = isRecord(found) ? found.permission : undefined;
      return { ok: true, value: permission === 'admin' || permission === 'write' };
    },

    async hooks(token, target) {
      const path = base(target);
      if (path == null) return missing;
      const list: unknown[] = [];
      for (let page = 1; ; page++) {
        const response = await request(token, `${path}?per_page=${PAGE}&page=${page}`);
        if (!response.ok) return hookRefused(response, target);
        const found = await json(response);
        if (!Array.isArray(found)) throw new GitHubError('upstream', response.status);
        list.push(...found);
        // GitHub names the next page in `Link`; a short page is the last one either way.
        const more = /rel="next"/.test(response.headers.get('link') ?? '');
        if (!more || found.length < PAGE) break;
        if (page >= pages) {
          logger.warn(
            '[events] a target holds more webhooks than are read; the rest are not seen',
            {
              pages,
            },
          );
          break;
        }
      }
      const hooks: ListedHook[] = [];
      for (const entry of list) {
        if (!isRecord(entry) || !isId(entry.id) || !isRecord(entry.config)) continue;
        const url = entry.config.url;
        if (typeof url !== 'string') continue;
        const events = Array.isArray(entry.events)
          ? entry.events.filter((event): event is string => typeof event === 'string')
          : [];
        hooks.push({ id: entry.id, url, events, active: entry.active !== false });
      }
      return { ok: true, value: hooks };
    },

    async create(token, target, spec) {
      const path = base(target);
      if (path == null) return missing;
      const response = await request(token, path, 'POST', { name: 'web', ...body(spec) });
      if (!response.ok) return hookRefused(response, target);
      const made = await json(response);
      if (!isRecord(made) || !isId(made.id)) throw new GitHubError('upstream', response.status);
      return { ok: true, value: made.id };
    },

    async update(token, target, id, spec) {
      const path = base(target);
      if (path == null || !isId(id)) return missing;
      const response = await request(token, `${path}/${id}`, 'PATCH', body(spec));
      if (!response.ok) return hookRefused(response, target);
      await response.body?.cancel().catch(() => undefined);
      return { ok: true, value: true };
    },

    async remove(token, target, id) {
      const path = base(target);
      if (path == null || !isId(id)) return missing;
      const response = await request(token, `${path}/${id}`, 'DELETE');
      // Already gone is what removing asked for.
      if (response.ok || response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: true, value: true };
      }
      return hookRefused(response, target);
    },
  };
}

export type TokenClient = ReturnType<typeof createTokenClient>;
