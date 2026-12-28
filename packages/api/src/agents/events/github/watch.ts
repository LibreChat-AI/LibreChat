import type { Watching, Followed, Sought, Reply, Seen } from '../provider';
import type { TokenClient, TokenItem } from './token';
import type { App } from './app';
import { itemKey, parseItemKey } from '../item';

/** A pull request a person or an agent named: its repository as `owner/name`, and its number. */
export interface PullRequestRef {
  repo: string;
  number: number;
}

/** A pull request or an issue; without a `kind` where what was written does not say which. */
export interface ItemRef extends PullRequestRef {
  kind?: 'pr' | 'issue';
}

const KINDS: Readonly<Record<string, ItemRef['kind']>> = { pull: 'pr', issues: 'issue' };
const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const SHORT = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#([1-9]\d{0,9})$/;

/**
 * Reads `owner/name#123`, or a pull request's or an issue's page on `host` such as
 * `https://github.com/owner/name/pull/123` (with anything after the number ignored).
 * `null` for anything else.
 */
export function parseGitHubItem(input: string, host = 'github.com'): ItemRef | null {
  const text = input.trim();
  const short = SHORT.exec(text);
  if (short != null) {
    if (short[1] === '.' || short[1] === '..' || short[2] === '.' || short[2] === '..') return null;
    return { repo: `${short[1]}/${short[2]}`, number: Number(short[3]) };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.host.toLowerCase() !== host.toLowerCase()) return null;
  const [owner, name, page, number] = url.pathname.split('/').filter((part) => part.length > 0);
  if (
    owner == null ||
    name == null ||
    page == null ||
    !Object.prototype.hasOwnProperty.call(KINDS, page) ||
    !SEGMENT.test(owner) ||
    !SEGMENT.test(name) ||
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..' ||
    !/^[1-9]\d{0,9}$/.test(number ?? '')
  ) {
    return null;
  }
  return { repo: `${owner}/${name}`, number: Number(number), kind: KINDS[page] };
}

/** `parseGitHubItem` for a pull request alone: an issue's page is `null`. */
export function parsePullRequest(input: string, host?: string): PullRequestRef | null {
  const ref = parseGitHubItem(input, host);
  return ref == null || ref.kind === 'issue' ? null : { repo: ref.repo, number: ref.number };
}

/**
 * What a person or an agent wrote, as the one way a pull request is shown and matched:
 * `owner/name#123`. `null` when it is not a pull request on `host`.
 */
export function pullRequestLabel(input: string, host?: string): string | null {
  const ref = parsePullRequest(input, host);
  return ref == null ? null : `${ref.repo}#${ref.number}`;
}

/** `pullRequestLabel` for a pull request or an issue: GitHub numbers both from one sequence. */
export function gitHubItemLabel(input: string, host?: string): string | null {
  const ref = parseGitHubItem(input, host);
  return ref == null ? null : `${ref.repo}#${ref.number}`;
}

/** A repository's pull request or issue as a conversation follows it. */
export function followed(
  repository: { id: number; name: string; url?: string },
  number: number,
  kind?: string,
): Followed {
  const issue = kind === 'issue';
  return {
    item: itemKey({
      provider: 'github',
      kind: issue ? 'issue' : 'pr',
      repo: repository.id,
      number,
    }),
    label: `${repository.name}#${number}`,
    ...(repository.url != null && {
      url: `${repository.url}/${issue ? 'issues' : 'pull'}/${number}`,
    }),
  };
}

/**
 * A pull request or an issue as a person's own token reads it. GitHub follows a renamed
 * repository and a transferred issue, so what the item is and where it is now are taken from
 * its answer, never from what was asked.
 */
export function gitHubSeeing(client: Pick<TokenClient, 'item'>, host: string) {
  return async (token: string, target: Sought): Promise<Reply<Seen>> => {
    const ref: TokenItem | null =
      'item' in target ? parseItemKey(target.item) : parseGitHubItem(target.reference, host);
    if (ref == null) return { ok: false, error: { code: 'missing' } };
    const found = await client.item(token, { repo: ref.repo, number: ref.number });
    if (!found.ok) return found;
    const page = parseGitHubItem(found.value.url, host);
    if (page?.kind == null) return { ok: false, error: { code: 'missing' } };
    return {
      ok: true,
      value: { kind: page.kind, reference: `${page.repo}#${page.number}` },
    };
  };
}

/**
 * Following a pull request or an issue: the repository must be one the installation holds, since only those
 * send the app their events, and the watch holds its numeric id, so a rename does not lose it.
 * The label is the repository's name as GitHub spells it now.
 */
export function gitHubWatching(app: Pick<App, 'repository'>): Watching {
  return {
    async find(installation, reference, kind) {
      const ref = parsePullRequest(reference);
      if (ref == null) {
        return { ok: false, error: { code: 'missing' } };
      }
      const found = await app.repository(Number(installation), ref.repo);
      if (!found.ok) {
        return found;
      }
      return { ok: true, value: followed(found.value, ref.number, kind) };
    },
  };
}
