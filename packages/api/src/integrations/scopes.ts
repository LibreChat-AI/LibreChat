import type {
  IntegrationFeatureFlags,
  IntegrationProvider,
  IntegrationFeature,
  IntegrationClient,
} from 'librechat-data-provider';

/**
 * Verified provider token lifetimes from official docs:
 * - GitHub OAuth App: non-expiring, revoked after 365 days unused.
 * - GitHub App user token (`ghu_`/`ghr_`): 8h (28,800s) access, 6 months (15,897,600s) rotating refresh.
 * - Linear OAuth 2.0 auth-code grant: 24h (86,400s) access, 30 days (2,592,000s) rotating refresh.
 */
export const INTEGRATION_TOKEN_LIFETIMES = {
  github_oauth_app: { expires: false, inactivityRevocationDays: 365 },
  github_app: {
    expires: true,
    accessSeconds: 28_800,
    refreshSeconds: 15_897_600,
    rotatingRefresh: true,
  },
  linear: {
    expires: true,
    accessSeconds: 86_400,
    refreshSeconds: 2_592_000,
    rotatingRefresh: true,
  },
} as const;

export const DEFAULT_INTEGRATION_SCOPES = {
  github: {
    oauth_app: {
      pulls: [] as readonly string[],
      pullsPrivate: ['repo'] as readonly string[],
      events: ['admin:repo_hook', 'admin:org_hook'] as readonly string[],
      tools: ['repo', 'read:org'] as readonly string[],
    },
    github_app: {
      pulls: ['pull_requests:read', 'checks:read', 'contents:read'] as readonly string[],
      events: ['repository_hooks:write', 'organization_hooks:write'] as readonly string[],
      tools: [] as readonly string[],
    },
  },
  linear: {
    oauth_app: {
      pulls: [] as readonly string[],
      events: [] as readonly string[],
      tools: ['read'] as readonly string[],
      toolsWrite: ['read', 'write'] as readonly string[],
    },
  },
  gitlab: { oauth_app: { pulls: ['read_api'] as readonly string[] } },
  bitbucket: { oauth_app: { pulls: [] as readonly string[] } },
} as const;

export interface IntegrationScopeOverrides {
  pulls?: readonly string[];
  pullsPrivate?: readonly string[];
  events?: readonly string[];
  tools?: readonly string[];
  toolsWrite?: readonly string[];
}

export interface RequiredScopesInput {
  provider: IntegrationProvider;
  client: IntegrationClient;
  features: Partial<IntegrationFeatureFlags>;
  privateRepos?: boolean;
  writeAccess?: boolean;
  overrides?: IntegrationScopeOverrides;
}

const dedupe = (values: readonly string[]): string[] =>
  Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));

function scopesForFeature(
  input: RequiredScopesInput,
  feature: IntegrationFeature,
): readonly string[] {
  const { provider, client, overrides } = input;
  if (provider === 'github') {
    if (client === 'github_app')
      return overrides?.[feature] ?? DEFAULT_INTEGRATION_SCOPES.github.github_app[feature];
    const d = DEFAULT_INTEGRATION_SCOPES.github.oauth_app;
    if (feature !== 'pulls') return overrides?.[feature] ?? d[feature];
    const base = overrides?.pulls ?? d.pulls;
    return input.privateRepos ? [...base, ...(overrides?.pullsPrivate ?? d.pullsPrivate)] : base;
  }
  if (provider === 'linear') {
    if (feature !== 'tools') return [];
    const d = DEFAULT_INTEGRATION_SCOPES.linear.oauth_app;
    return input.writeAccess
      ? (overrides?.toolsWrite ?? d.toolsWrite)
      : (overrides?.tools ?? d.tools);
  }
  if (feature !== 'pulls') return [];
  const d =
    provider === 'gitlab'
      ? DEFAULT_INTEGRATION_SCOPES.gitlab
      : DEFAULT_INTEGRATION_SCOPES.bitbucket;
  return overrides?.pulls ?? d.oauth_app.pulls;
}

export function requiredScopes(input: RequiredScopesInput): string[] {
  const out: string[] = [];
  if (input.features.pulls) out.push(...scopesForFeature(input, 'pulls'));
  if (input.features.events) out.push(...scopesForFeature(input, 'events'));
  if (input.features.tools) out.push(...scopesForFeature(input, 'tools'));
  return dedupe(out);
}

export const unionScopes = (granted: readonly string[], required: readonly string[]): string[] =>
  dedupe([...granted, ...required]);

export const authorizationScopes = (
  input: RequiredScopesInput,
  granted: readonly string[] = [],
): string[] =>
  input.client === 'github_app' || input.client === 'token'
    ? []
    : unionScopes(granted, requiredScopes(input));

export function missingScopes(
  granted: readonly string[],
  required: readonly string[],
  client: IntegrationClient = 'oauth_app',
): string[] {
  const held = new Set(dedupe(granted));
  const isApp = client === 'github_app';
  return dedupe(required).filter(
    (need) =>
      !held.has(need) &&
      !(isApp && need.endsWith(':read') && held.has(`${need.slice(0, -5)}:write`)),
  );
}

export const formatScopeParam = (
  provider: IntegrationProvider,
  scopes: readonly string[],
): string => dedupe(scopes).join(provider === 'linear' ? ',' : ' ');
