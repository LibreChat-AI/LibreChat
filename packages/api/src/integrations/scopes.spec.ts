import type { RequiredScopesInput } from './scopes';
import {
  missingScopes,
  requiredScopes,
  unionScopes,
  formatScopeParam,
  authorizationScopes,
  INTEGRATION_TOKEN_LIFETIMES,
} from './scopes';

const gh = (features: RequiredScopesInput['features'], extra: Partial<RequiredScopesInput> = {}) =>
  requiredScopes({ provider: 'github', client: 'oauth_app', features, ...extra });

describe('integration feature-to-scopes map', () => {
  it('requests GitHub OAuth App scopes per enabled feature and private-repo trigger', () => {
    expect(gh({ pulls: true })).toEqual([]);
    expect(gh({ pulls: true }, { privateRepos: true })).toEqual(['repo']);
    expect(gh({ pulls: true, events: true })).toEqual(['admin:repo_hook', 'admin:org_hook']);
    expect(gh({ pulls: true, events: true, tools: true }, { privateRepos: true })).toEqual([
      'repo',
      'admin:repo_hook',
      'admin:org_hook',
      'read:org',
    ]);
  });

  it('models GitHub App fine-grained permissions without OAuth scopes', () => {
    const app = {
      provider: 'github' as const,
      client: 'github_app' as const,
      features: { pulls: true, events: true, tools: true },
    };
    expect(requiredScopes(app)).toEqual([
      'pull_requests:read',
      'checks:read',
      'contents:read',
      'repository_hooks:write',
      'organization_hooks:write',
    ]);
    expect(authorizationScopes(app)).toEqual([]);
    expect(
      missingScopes(
        ['pull_requests:write', 'checks:read', 'contents:read'],
        ['pull_requests:read', 'checks:read', 'contents:read'],
        'github_app',
      ),
    ).toEqual([]);
  });

  it('maps Linear scopes, overrides, implications, delimiters, and verified token lifetimes', () => {
    const lin = (writeAccess?: boolean) =>
      requiredScopes({
        provider: 'linear',
        client: 'oauth_app',
        features: { pulls: true, events: true, tools: true },
        writeAccess,
      });
    expect(lin()).toEqual(['read']);
    const rw = lin(true);
    expect(rw).toEqual(['read', 'write']);
    expect(formatScopeParam('linear', rw)).toBe('read,write');
    expect(formatScopeParam('github', ['repo', 'read:org'])).toBe('repo read:org');
    expect(gh({ events: true }, { overrides: { events: ['admin:repo_hook'] } })).toEqual([
      'admin:repo_hook',
    ]);
    expect(unionScopes(['read:org'], ['repo', 'read:org'])).toEqual(['read:org', 'repo']);
    expect(missingScopes(['repo'], ['repo', 'admin:repo_hook'])).toEqual([]);
    expect(missingScopes(['repo'], ['admin:repo_hook', 'admin:org_hook'])).toEqual([
      'admin:org_hook',
    ]);
    expect(missingScopes(['admin:org'], ['read:org'])).toEqual([]);
    expect(missingScopes(['public_repo'], ['admin:repo_hook'])).toEqual(['admin:repo_hook']);
    expect(missingScopes(['read'], ['read', 'write'], 'oauth_app', 'linear')).toEqual(['write']);
    expect(INTEGRATION_TOKEN_LIFETIMES.github_oauth_app.expires).toBe(false);
    expect(INTEGRATION_TOKEN_LIFETIMES.github_app.accessSeconds).toBe(28_800);
    expect(INTEGRATION_TOKEN_LIFETIMES.github_app.refreshSeconds).toBe(15_897_600);
    expect(INTEGRATION_TOKEN_LIFETIMES.linear.accessSeconds).toBe(86_400);
    expect(INTEGRATION_TOKEN_LIFETIMES.linear.refreshSeconds).toBe(2_592_000);
  });
});
