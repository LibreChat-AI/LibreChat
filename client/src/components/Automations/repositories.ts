/** Matches `packages/api/src/agents/events/github/token.ts` (`SEGMENT`). */
const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const HOST = /^(?:(?:www\.)?github\.com|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+ghe\.com)$/i;
const GIT = /^git@([^:/\s]+):\/?(.+)$/i;

const isSegment = (value: string) => SEGMENT.test(value) && value !== '.' && value !== '..';
const pair = (owner: string, name: string, wildcard = false) =>
  isSegment(owner) && (isSegment(name) || (wildcard && name === '*')) ? `${owner}/${name}` : null;

export function parseRepository(raw: string): string | null {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  if (/^https:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (url.username || url.password || !HOST.test(url.host)) return null;
      const [owner = '', repo = ''] = url.pathname.replace(/^\/|\/+$/g, '').split('/');
      return pair(owner, repo.replace(/\.git$/i, ''));
    } catch {
      return null;
    }
  }
  const ssh = GIT.exec(text);
  if (ssh) {
    if (!HOST.test(ssh[1])) return null;
    const parts = ssh[2].replace(/\/+$/, '').split('/');
    return parts.length === 2 ? pair(parts[0], parts[1].replace(/\.git$/i, '')) : null;
  }
  /** GitHub's id of a repository, which a rename leaves as it is. */
  if (/^[1-9]\d*$/.test(text)) return text;
  const parts = text.split('/');
  return parts.length === 2 ? pair(parts[0], parts[1], true) : null;
}

export function splitRepositories(raw: string, existing: readonly string[]) {
  const seen = new Set(existing.map((entry) => entry.toLowerCase()));
  const added: string[] = [];
  const rejected: string[] = [];
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    const parsed = parseRepository(token);
    if (parsed == null) rejected.push(token);
    else if (!seen.has(parsed.toLowerCase())) {
      seen.add(parsed.toLowerCase());
      added.push(parsed);
    }
  }
  return { added, rejected };
}
