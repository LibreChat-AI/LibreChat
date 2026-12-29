import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Display attributes may contain several values. Never coerce objects or IDs to text. */
export function profileText(value: unknown, separator = ' '): string {
  if (Array.isArray(value)) {
    return value.filter((part) => typeof part === 'string' && part.trim()).join(separator);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value : '';
}

/** Join present name parts; fall back to `fallback` when none are usable. */
export function profileName(parts: readonly unknown[], fallback?: unknown): string | undefined {
  const joined = parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ');
  if (joined) {
    return joined;
  }
  const display = typeof fallback === 'string' ? fallback.trim() : '';
  return display || undefined;
}

/** The first value an attribute holds; a blank one counts as absent. */
export function first(value: unknown): unknown {
  const present = (item: unknown) =>
    item != null && (typeof item !== 'string' || item.trim() !== '');
  if (Array.isArray(value)) return value.find(present);
  return present(value) ? value : undefined;
}

export function profileEmail(value: unknown): value is string {
  // Validate the shape the user schema requires without rewriting an existing lookup key.
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

type GitHubEmail = { value?: unknown; primary?: boolean; verified?: boolean };

/** passport-github2 preserves verification only with allRawEmails, in provider order. */
export function getGitHubEmail(emails?: GitHubEmail[]): { email: string; emailVerified: boolean } {
  if (!Array.isArray(emails)) {
    return { email: '', emailVerified: false };
  }
  const primary = emails.find((entry) => entry?.primary === true);
  const email = profileEmail(primary?.value) ? primary.value : '';
  return { email, emailVerified: email !== '' && primary?.verified === true };
}

export function parseGitHubId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Prefer the raw provider payload ID when present so `"undefined"` coercion cannot leak in. */
export function getGitHubProfileId(profile?: {
  id?: unknown;
  _json?: { id?: unknown };
}): string | undefined {
  return parseGitHubId(profile?._json ? profile._json.id : profile?.id);
}

type OAuth2GetCallback = (err: unknown, body?: string | Buffer) => void;

export type GitHubUserProfileStrategy = {
  _oauth2: { get: (url: string, accessToken: string, callback: OAuth2GetCallback) => void };
  _userProfileURL: string;
  _userEmailURL: string;
  _scope?: string | string[];
  _scopeSeparator?: string;
  _allRawEmails?: boolean;
  userProfile: (
    accessToken: string,
    done: (err?: Error | null, profile?: Record<string, unknown>) => void,
  ) => void;
};

const authFailedError = (message: string): Error =>
  Object.assign(new Error(message), { code: ErrorTypes.AUTH_FAILED });

function canAccessGitHubEmail(scope: string | string[] | undefined, separator = ','): boolean {
  const scopes = typeof scope === 'string' ? scope.split(separator) : scope;
  return (
    Array.isArray(scopes) && scopes.some((s) => s.trim() === 'user' || s.trim() === 'user:email')
  );
}

function parseJsonBody(raw: string | Buffer | undefined): unknown {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (typeof text !== 'string') throw new Error('Response body is not text');
  return JSON.parse(text);
}

/**
 * Replaces `passport-github2`'s `userProfile` so malformed profile or email payloads
 * cannot throw uncaught inside `_oauth2.get` callbacks and a missing `id` stays absent.
 */
export function wrapGitHubUserProfile<T extends GitHubUserProfileStrategy>(strategy: T): T {
  strategy.userProfile = function (accessToken, done) {
    let settled = false;
    const finish = (err?: Error | null, profile?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      done(err, profile);
    };

    const fail = (message: string, err?: unknown) => {
      if (err !== undefined) {
        logger.warn(`[githubStrategy] ${message}`, getSafeErrorMetadata(err));
      } else {
        logger.warn(`[githubStrategy] ${message}`);
      }
      finish(authFailedError(message));
    };

    try {
      this._oauth2.get(this._userProfileURL, accessToken, (err, body) => {
        if (err) return fail('Failed to fetch user profile', err);
        let json: Record<string, unknown>;
        try {
          const parsed = parseJsonBody(body);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return fail('Failed to parse user profile');
          }
          json = parsed as Record<string, unknown>;
        } catch (parseErr) {
          return fail('Failed to parse user profile', parseErr);
        }

        const profile: Record<string, unknown> = {
          provider: 'github',
          id: parseGitHubId(json.id),
          nodeId: json.node_id,
          displayName: json.name,
          username: json.login,
          profileUrl: json.html_url,
          _raw: body,
          _json: json,
          ...(json.email ? { emails: [{ value: json.email }] } : {}),
          ...(json.avatar_url ? { photos: [{ value: json.avatar_url }] } : {}),
        };
        if (!canAccessGitHubEmail(this._scope, this._scopeSeparator)) {
          return finish(null, profile);
        }

        try {
          this._oauth2.get(this._userEmailURL, accessToken, (emailErr, emailBody) => {
            if (emailErr) return fail('Failed to fetch user emails', emailErr);
            let rawEmails: unknown;
            try {
              rawEmails = parseJsonBody(emailBody);
            } catch (parseErr) {
              return fail('Failed to parse user emails', parseErr);
            }
            if (!Array.isArray(rawEmails) || rawEmails.length === 0) {
              return fail('Failed to fetch user emails');
            }
            const emails: Array<Record<string, unknown> & { value: unknown }> = rawEmails.flatMap(
              (entry) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
                const { email, ...rest } = entry as Record<string, unknown>;
                return [{ ...rest, value: email }];
              },
            );
            if (emails.length === 0) return fail('Failed to fetch user emails');

            if (this._allRawEmails) {
              profile.emails = emails;
            } else {
              const primary = emails.find((entry) => entry.primary === true);
              if (primary) profile.emails = [{ value: primary.value }];
            }
            finish(null, profile);
          });
        } catch (emailErr) {
          fail('Failed to fetch user emails', emailErr);
        }
      });
    } catch (err) {
      fail('Failed to fetch user profile', err);
    }
  };

  return strategy;
}
