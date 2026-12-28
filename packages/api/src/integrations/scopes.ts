import type {
  IntegrationFeatureFlags,
  IntegrationProvider,
  IntegrationFeature,
  IntegrationClient,
} from 'librechat-data-provider';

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
      pulls: [],
      pullsPrivate: ['repo'],
      events: ['admin:repo_hook', 'admin:org_hook'],
      tools: ['repo', 'read:org'],
    },
    github_app: {
      pulls: ['pull_requests:read', 'checks:read', 'contents:read'],
      events: ['repository_hooks:write', 'organization_hooks:write'],
      tools: [],
    },
  },
  linear: {
    oauth_app: { pulls: [], events: [], tools: ['read'], toolsWrite: ['read', 'write'] },
  },
  gitlab: { oauth_app: { pulls: ['read_api'] } },
  bitbucket: { oauth_app: { pulls: [] } },
} as const;

// GitHub OAuth App parent -> implied child scopes (`repo` implies `admin:repo_hook`, not `admin:org_hook`).
const GITHUB_OAUTH_IMPLIED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  repo: [
    'public_repo',
    'repo:status',
    'repo_deployment',
    'repo:invite',
    'security_events',
    'admin:repo_hook',
  ],
  'admin:repo_hook': ['write:repo_hook'],
  'write:repo_hook': ['read:repo_hook'],
  'admin:org': ['write:org'],
  'write:org': ['read:org'],
  user: ['read:user', 'user:email', 'user:follow'],
  'admin:public_key': ['write:public_key'],
  'write:public_key': ['read:public_key'],
  'admin:gpg_key': ['write:gpg_key'],
  'write:gpg_key': ['read:gpg_key'],
  'admin:ssh_signing_key': ['write:ssh_signing_key'],
  'write:ssh_signing_key': ['read:ssh_signing_key'],
};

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

function expandGitHubOAuthScopes(scopes: readonly string[]): Set<string> {
  const held = new Set(dedupe(scopes));
  const queue = Array.from(held);
  while (queue.length > 0) {
    for (const child of GITHUB_OAUTH_IMPLIED_SCOPES[queue.pop()!] ?? []) {
      if (!held.has(child)) {
        held.add(child);
        queue.push(child);
      }
    }
  }
  return held;
}

function scopesForFeature(
  input: RequiredScopesInput,
  feature: IntegrationFeature,
): readonly string[] {
  const { provider, client, overrides } = input;
  if (provider === 'github') {
    if (client === 'github_app')
      return overrides?.[feature] ?? DEFAULT_INTEGRATION_SCOPES.github.github_app[feature];
    const d = DEFAULT_INTEGRATION_SCOPES.github.oauth_app;
    if (feature === 'events' && input.privateRepos && !input.features.pulls) {
      return [...(overrides?.events ?? d.events), ...(overrides?.pullsPrivate ?? d.pullsPrivate)];
    }
    if (feature !== 'pulls') return overrides?.[feature] ?? d[feature];
    const base = overrides?.pulls ?? d.pulls;
    return input.privateRepos ? [...base, ...(overrides?.pullsPrivate ?? d.pullsPrivate)] : base;
  }
  if (provider === 'linear') {
    const d = DEFAULT_INTEGRATION_SCOPES.linear.oauth_app;
    if (feature !== 'tools') return [];
    return input.writeAccess
      ? (overrides?.toolsWrite ?? d.toolsWrite)
      : (overrides?.tools ?? d.tools);
  }
  if (feature !== 'pulls') return [];
  return overrides?.pulls ?? DEFAULT_INTEGRATION_SCOPES[provider].oauth_app.pulls;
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
  provider: IntegrationProvider = 'github',
): string[] {
  const isApp = client === 'github_app';
  const held =
    !isApp && provider === 'github' ? expandGitHubOAuthScopes(granted) : new Set(dedupe(granted));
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
