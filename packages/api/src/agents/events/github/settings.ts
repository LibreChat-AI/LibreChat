import { createHash } from 'node:crypto';
import { DEFAULT_CONNECTION_KINDS } from 'librechat-data-provider';
import type { EventConfig, Env } from '../provider';
import type { AppConfig } from './app';
import { resolvePullRequestHost, resolveTokenReference } from '~/pulls/settings';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '~/pulls/shared';
import { DEFAULT_GITHUB_HOST } from '~/pulls/github';
import { DEFAULT_HOOK_PAGES } from './token';

/** How long an answer about an account's write access is reused when none is set: 5 minutes. */
export const ACCESS_TTL_MS = 300_000;

/** The GitHub App's resolved credentials. Never log or return `app.key` or `secret`. */
export interface GitHubSettings {
  /**
   * The deployment's app. Absent where no app is configured and only token connections are
   * allowed: deliveries then arrive only at token connections' own addresses.
   */
  app?: AppConfig;
  /** The app's webhook secret, which `github.verify` checks deliveries against. */
  secret?: string;
  /** How long an answer about an account's write access is reused; 0 asks every time. */
  accessTtlMs: number;
  /** The GitHub host the app and every token connection belong to. */
  host: string;
  /** Longest one request to GitHub may take. */
  timeoutMs: number;
  /** Whether a GitHub token connection may be added: the deployment lists `github_token`. */
  tokens: boolean;
  /** Most pages of webhooks a token connection reads from one target. */
  hookPages: number;
}

/** A PEM kept on one line in an environment variable writes its line breaks as `\n`. */
function pem(value: string): string {
  return value.replace(/\\n/g, '\n').trim();
}

/**
 * `endpoints.agents.events.github` resolved against the environment. `null` when no app is
 * configured, a reference does not resolve, or the host is not one.
 */
export function resolveGitHub(config: Partial<EventConfig>, env: Env): GitHubSettings | null {
  const github = config.github;
  const tokens = (config.connections?.kinds ?? DEFAULT_CONNECTION_KINDS).includes('github_token');
  const hookPages = config.connections?.hookPages ?? DEFAULT_HOOK_PAGES;
  if (github == null) {
    // Token connections need no app: each signs its own webhooks with a secret of its own. They
    // keep working when the kind is taken off the list; only new ones are refused (`tokens`).
    return {
      accessTtlMs: ACCESS_TTL_MS,
      host: DEFAULT_GITHUB_HOST,
      timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      tokens,
      hookPages,
    };
  }
  const id = resolveTokenReference(github.appId, env);
  const key = resolveTokenReference(github.privateKey, env);
  const secret = resolveTokenReference(github.webhookSecret, env);
  const host = resolvePullRequestHost(github.host, 'github');
  if (id == null || key == null || secret == null || host == null) {
    return null;
  }
  const timeoutMs =
    github.requestTimeoutSeconds == null
      ? DEFAULT_REQUEST_TIMEOUT_MS
      : github.requestTimeoutSeconds * 1000;
  // Only binding needs the OAuth client, so deliveries are verified without it.
  const clientId = github.clientId == null ? null : resolveTokenReference(github.clientId, env);
  const clientSecret =
    github.clientSecret == null ? null : resolveTokenReference(github.clientSecret, env);
  const client = clientId && clientSecret ? { id: clientId, secret: clientSecret } : undefined;
  const accessTtlMs =
    github.accessTtlSeconds == null ? ACCESS_TTL_MS : github.accessTtlSeconds * 1000;
  return {
    app: { id, key: pem(key), host, timeoutMs, ...(client && { client }) },
    secret,
    accessTtlMs,
    host,
    timeoutMs,
    tokens,
    hookPages,
  };
}

/**
 * What tells one app configuration from another, so the app's client, its tokens and its
 * access answers are kept until the configuration changes. A digest: it holds no credential.
 */
export function gitHubKey(settings: GitHubSettings): string {
  const { app } = settings;
  return createHash('sha256')
    .update(
      JSON.stringify([
        app?.id ?? null,
        settings.host,
        settings.timeoutMs,
        app?.key ?? null,
        app?.client?.id ?? null,
        app?.client?.secret ?? null,
        settings.secret ?? null,
        settings.accessTtlMs,
        settings.tokens,
        settings.hookPages,
      ]),
    )
    .digest('hex');
}
