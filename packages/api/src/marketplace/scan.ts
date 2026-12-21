import { createHash } from 'crypto';
import type { TListingScanFinding } from 'librechat-data-provider';

/** Bump when a rule changes, so stored versions say which scanner saw them. */
export const SCANNER_VERSION = 2;

export interface ScanFile {
  path: string;
  text: string;
}

export interface ScanResult {
  /** Hard blocks: nothing is stored while any exists. Path and rule only, never the value. */
  blocked: TListingScanFinding[];
  /** The author must acknowledge these before a version is stored. */
  warnings: TListingScanFinding[];
}

/**
 * Quantifiers before a literal are bounded: an unbounded one backtracks quadratically on long runs.
 * Prefixes start after any non-alphanumeric character, an underscore included (`backup_sk-...`).
 */
const SECRET_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: 'api-key', pattern: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/ },
  { rule: 'github-token', pattern: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/ },
  { rule: 'github-token', pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}/ },
  { rule: 'slack-token', pattern: /(?<![A-Za-z0-9])xox[abpr]-[A-Za-z0-9-]{10,}/ },
  { rule: 'aws-access-key', pattern: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Za-z])/ },
  {
    rule: 'jwt',
    pattern: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,1024}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
  { rule: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'stripe-key', pattern: /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{16,}/ },
  { rule: 'google-api-key', pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
  { rule: 'gitlab-token', pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/ },
  { rule: 'huggingface-token', pattern: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/ },
  {
    rule: 'slack-webhook',
    pattern:
      /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}/,
  },
  {
    // A literal header value; a placeholder (${VAR}, {{name}}, <token>) is not a credential.
    rule: 'bearer-token',
    pattern: /authorization["']?\s*[:=]\s*["']?bearer\s+(?![$<{])[A-Za-z0-9._~+/-]{16,}/i,
  },
  /** A header value stored on its own, as a JSON payload keeps it apart from its name. */
  { rule: 'bearer-token', pattern: /^\s*bearer\s+(?![$<{])[A-Za-z0-9._~+/-]{16,}\s*$/i },
  {
    // user:password userinfo; a password that is one complete placeholder (${VAR}, {name}, {{name}}, <value>, or encoded) is a template, not a credential.
    rule: 'url-credentials',
    pattern:
      /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/?#@:]*:(?!(?:\$\{[^}@\s/]{0,128}\}|\{\{[^}@\s/]{0,128}\}\}|\{[^}@\s/]{0,128}\}|<[^>@\s/]{0,128}>|(?:%24)?%7B(?:(?!%7D)[^@\s/]){0,128}%7D|%7B%7B(?:(?!%7D)[^@\s/]){0,128}%7D%7D|%3C(?:(?!%3E)[^@\s/]){0,128}%3E)@)[^\s/?#@]+@/i,
  },
  {
    // Username-only userinfo (https://<token>@host); a username that is one complete placeholder, or the conventional `git` user, is exempt.
    rule: 'url-credentials',
    pattern:
      /\b[a-z][a-z0-9+.-]{0,31}:\/\/(?!(?:git|\$\{[^}@\s/:]{0,128}\}|\{\{[^}@\s/:]{0,128}\}\}|\{[^}@\s/:]{0,128}\}|<[^>@\s/:]{0,128}>|(?:%24)?%7B(?:(?!%7D)[^@\s/:]){0,128}%7D|%7B%7B(?:(?!%7D)[^@\s/:]){0,128}%7D%7D|%3C(?:(?!%3E)[^@\s/:]){0,128}%3E)@)[^\s/?#@:]+@/i,
  },
  {
    // A value is exempt only when it is one complete placeholder (${VAR}, {name}, {{name}}, <value>, or their URL-encoded forms) ending the value, as a quote or bracket around a URL does too, and an empty value is no credential; each is at most 128 characters so no quantifier backtracks quadratically.
    rule: 'url-credential-param',
    pattern:
      /[?&](?:token|key|secret|password|passwd|pwd|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)=(?!(?:\$\{[^}&\s#]{0,128}\}|\{\{[^}&\s#]{0,128}\}\}|\{[^}&\s#]{0,128}\}|<[^>&\s#]{0,128}>|%7B%7B(?:(?!%7D)[^&\s#]){0,128}%7D%7D|(?:%24|\$)?%7B(?:(?!%7D)[^&\s#]){0,128}%7D|%3C(?:(?!%3E)[^&\s#]){0,128}%3E)(?:[&\s#"'`)\]>]|$))[^&\s#"'`)\]>]+/i,
  },
];

const ENTROPY_CANDIDATE = /[A-Za-z0-9_+=-]{32,}/g;
/** A long hex run is a common key or token shape; hashes look the same, so it only warns. */
const HEX_CANDIDATE = /(?<![0-9a-f])[0-9a-f]{32,}(?![0-9a-f])/i;
/**
 * Characters that change what a reader sees without being seen: Unicode tag characters and bidi
 * embedding, override and isolate controls. They block; other format characters only warn,
 * except the joiners that emoji and several scripts rely on.
 */
const HIDDEN = /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069]/u;
const FORMAT = /(?![\u200C\u200D])\p{Cf}/u;
const ENTROPY_THRESHOLD = 4.2;

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function looksRandom(value: string): boolean {
  return /\d/.test(value) && /[A-Za-z]/.test(value) && entropy(value) >= ENTROPY_THRESHOLD;
}

/** Whether any long run in the text looks like a random token. */
export function hasRandomToken(text: string): boolean {
  for (const match of text.matchAll(ENTROPY_CANDIDATE)) {
    if (looksRandom(match[0])) {
      return true;
    }
  }
  return false;
}

/** The URL-decoded text, so `%74oken=` and `api%5Fkey=` match the same rules as their plain forms. */
function decode(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** Raw or URL-decoded, as `scan` reads text, so an encoded credential is caught either way. */
const leaks = (text: string): boolean => {
  const decoded = decode(text);
  return SECRET_RULES.some(
    ({ pattern }) => pattern.test(text) || (decoded !== text && pattern.test(decoded)),
  );
};

/** A file path that is safe to report: one carrying a credential shape is replaced. */
export const redactPath = (path: string): string => (leaks(path) ? '[redacted]' : path);

/** Every string in a JSON value with the path that reaches it; a key that looks like a secret is scanned too and shown redacted. */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') {
    yield [path, value];
  } else if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      yield* strings(value[index], `${path}[${index}]`);
    }
  } else if (value != null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const secret = leaks(key);
      const next = `${path}.${secret ? '[redacted]' : key}`;
      if (secret) {
        yield [next, key];
      }
      yield* strings(child, next);
    }
  }
}

/**
 * Scans the canonical payload and every text file. Known token shapes, URL passwords and
 * credential-named query parameters block; long random-looking strings only warn.
 */
export function scanListingContent(
  payload: unknown,
  files: readonly ScanFile[],
  card?: unknown,
  changelog?: string,
): ScanResult {
  const blocked: TListingScanFinding[] = [];
  const warnings: TListingScanFinding[] = [];
  const seen = new Set<string>();
  const add = (list: TListingScanFinding[], path: string, rule: string) => {
    const key = `${path}\0${rule}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push({ path, rule });
    }
  };
  const scan = (path: string, text: string) => {
    if (HIDDEN.test(text)) {
      add(blocked, path, 'hidden-characters');
    } else if (FORMAT.test(text)) {
      add(warnings, path, 'format-characters');
    }
    const decoded = decode(text);
    for (const { rule, pattern } of SECRET_RULES) {
      if (pattern.test(text) || (decoded !== text && pattern.test(decoded))) {
        add(blocked, path, rule);
      }
    }
    for (const match of text.matchAll(ENTROPY_CANDIDATE)) {
      if (looksRandom(match[0])) {
        add(warnings, path, 'high-entropy');
        break;
      }
    }
    if (HEX_CANDIDATE.test(text)) {
      add(warnings, path, 'hex-token');
    }
  };
  for (const [path, text] of strings(payload, 'payload')) {
    scan(path, text);
  }
  if (card !== undefined) {
    for (const [path, text] of strings(card, 'card')) {
      scan(path, text);
    }
  }
  if (changelog) {
    scan('changelog', changelog);
  }
  files.forEach((file, index) => {
    const hidden =
      leaks(file.path) ||
      HIDDEN.test(file.path) ||
      [...file.path.matchAll(ENTROPY_CANDIDATE)].some((match) => looksRandom(match[0]));
    const path = hidden ? `files[${index}]` : `files.${file.path}`;
    /** A credential or random token in the file name is flagged too; the path never echoes it. */
    if (hidden) {
      scan(path, file.path);
    }
    scan(path, file.text);
  });
  return { blocked, warnings };
}

/** JSON with every object's keys sorted, so equal payloads serialize to equal bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) => {
    if (node != null && typeof node === 'object' && !Array.isArray(node)) {
      return Object.fromEntries(
        Object.entries(node as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
      );
    }
    return node;
  });
}

export const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** sha256 of the canonical payload JSON plus the sorted `path:hash` of every file. */
export function payloadHash(
  payload: unknown,
  files: ReadonlyArray<{ path: string; sha256: string }>,
): string {
  const lines = files
    .map((file) => `${file.path}:${file.sha256}`)
    .sort()
    .join('\n');
  return sha256(`${canonicalJson(payload)}\n${lines}`);
}
