import type { Watching } from '../provider';
import type { App } from './app';
import { itemKey } from '../item';

/** A pull request a person or an agent named: its repository as `owner/name`, and its number. */
export interface PullRequestRef {
  repo: string;
  number: number;
}

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const SHORT = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#([1-9]\d{0,9})$/;

/**
 * Reads `owner/name#123`, or a pull request's page on `host` such as
 * `https://github.com/owner/name/pull/123` (with anything after the number ignored).
 * `null` for anything else.
 */
export function parsePullRequest(input: string, host = 'github.com'): PullRequestRef | null {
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
  const [owner, name, kind, number] = url.pathname.split('/').filter((part) => part.length > 0);
  if (
    owner == null ||
    name == null ||
    kind !== 'pull' ||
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
  return { repo: `${owner}/${name}`, number: Number(number) };
}

/**
 * What a person or an agent wrote, as the one way a pull request is shown and matched:
 * `owner/name#123`. `null` when it is not a pull request on `host`.
 */
export function pullRequestLabel(input: string, host?: string): string | null {
  const ref = parsePullRequest(input, host);
  return ref == null ? null : `${ref.repo}#${ref.number}`;
}

/**
 * Following a pull request: the repository must be one the installation holds, since only those
 * send the app their events, and the watch holds its numeric id, so a rename does not lose it.
 * The label is the repository's name as GitHub spells it now.
 */
export function gitHubWatching(app: Pick<App, 'repository'>): Watching {
  return {
    async find(installation, reference) {
      const ref = parsePullRequest(reference);
      if (ref == null) {
        return { ok: false, error: { code: 'missing' } };
      }
      const found = await app.repository(Number(installation), ref.repo);
      if (!found.ok) {
        return found;
      }
      const { id, name, url } = found.value;
      return {
        ok: true,
        value: {
          item: itemKey({ provider: 'github', kind: 'pr', repo: id, number: ref.number }),
          label: `${name}#${ref.number}`,
          ...(url != null && { url: `${url}/pull/${ref.number}` }),
        },
      };
    },
  };
}
