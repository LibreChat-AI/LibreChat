import {
  integrationFeatures,
  normalizeIntegrationHost,
  DEFAULT_INTEGRATION_FLOW_MINUTES,
  DEFAULT_INTEGRATION_MAX_ACCOUNTS,
  DEFAULT_INTEGRATION_RETENTION_DAYS,
  DEFAULT_INTEGRATION_REQUEST_SECONDS,
} from 'librechat-data-provider';
import type { IntegrationFeatureFlags, IntegrationFeature } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { IntegrationScopeOverrides } from './scopes';
import { resolveTokenReference } from '~/pulls/reference';

type Env = Readonly<Record<string, string | undefined>>;

/** The GitHub client users sign in with, resolved from `integrations.github` and the env. */
export interface GitHubIntegration {
  provider: 'github';
  host: string;
  client: 'oauth_app' | 'github_app';
  clientId: string;
  clientSecret: string;
  /** Features the operator allows; a user turns each on per account. */
  features: IntegrationFeatureFlags;
  overrides?: IntegrationScopeOverrides;
  flowMinutes: number;
  requestSeconds: number;
  retentionDays: number;
  maxAccounts: number;
  revoke: boolean;
}

/**
 * The OAuth App when both of its references resolve, else the GitHub App's user authorization;
 * `null` when the block is absent, turned off, on an invalid host, or neither client resolves.
 */
export function resolveGitHubIntegration(
  config: AppConfig['integrations'],
  env: Env,
): GitHubIntegration | null {
  const github = config?.github;
  if (github == null || github.enabled === false) return null;
  const host = normalizeIntegrationHost('github', github.host);
  if (host == null) return null;
  const pick = (client: { clientId?: string; clientSecret?: string } | undefined) => {
    const clientId = resolveTokenReference(client?.clientId, env);
    const clientSecret = resolveTokenReference(client?.clientSecret, env);
    return clientId != null && clientSecret != null ? { clientId, clientSecret } : null;
  };
  const oauthApp = pick(github.oauthApp);
  const app = oauthApp == null ? pick(github.app) : null;
  const credentials = oauthApp ?? app;
  if (credentials == null) return null;
  const features = Object.fromEntries(
    integrationFeatures.map((f: IntegrationFeature) => [f, github.features?.[f] !== false]),
  ) as IntegrationFeatureFlags;
  return {
    provider: 'github',
    host,
    client: oauthApp != null ? 'oauth_app' : 'github_app',
    ...credentials,
    features,
    ...(github.scopes != null ? { overrides: github.scopes } : {}),
    flowMinutes:
      github.flowTimeoutMinutes ?? config?.flowTimeoutMinutes ?? DEFAULT_INTEGRATION_FLOW_MINUTES,
    requestSeconds:
      github.requestTimeoutSeconds ??
      config?.requestTimeoutSeconds ??
      DEFAULT_INTEGRATION_REQUEST_SECONDS,
    retentionDays:
      github.retentionDays ?? config?.retentionDays ?? DEFAULT_INTEGRATION_RETENTION_DAYS,
    maxAccounts: config?.maxAccountsPerProvider ?? DEFAULT_INTEGRATION_MAX_ACCOUNTS,
    revoke: config?.revokeOnDisconnect !== false,
  };
}
