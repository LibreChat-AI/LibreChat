import {
  missingScopes,
  requiredScopes,
  unionScopes,
  formatScopeParam,
  authorizationScopes,
  INTEGRATION_TOKEN_LIFETIMES,
} from './scopes';

describe('integration feature-to-scopes map', () => {
  it('requests GitHub OAuth App scopes per enabled feature and private-repo trigger', () => {
    expect(
      requiredScopes({ provider: 'github', client: 'oauth_app', features: { pulls: true } }),
    ).toEqual([]);
    expect(
      requiredScopes({
        provider: 'github',
        client: 'oauth_app',
        features: { pulls: true },
        privateRepos: true,
      }),
    ).toEqual(['repo']);
    expect(
      requiredScopes({
        provider: 'github',
        client: 'oauth_app',
        features: { pulls: true, events: true },
      }),
    ).toEqual(['admin:repo_hook', 'admin:org_hook']);
    expect(
      requiredScopes({
        provider: 'github',
        client: 'oauth_app',
        features: { pulls: true, events: true, tools: true },
        privateRepos: true,
      }),
    ).toEqual(['repo', 'admin:repo_hook', 'admin:org_hook', 'read:org']);
  });

  it('models GitHub App fine-grained permissions without OAuth scopes', () => {
    expect(
      requiredScopes({
        provider: 'github',
        client: 'github_app',
        features: { pulls: true, events: true, tools: true },
      }),
    ).toEqual([
      'pull_requests:read',
      'checks:read',
      'contents:read',
      'repository_hooks:write',
      'organization_hooks:write',
    ]);
    expect(
      authorizationScopes({
        provider: 'github',
        client: 'github_app',
        features: { pulls: true, events: true },
      }),
    ).toEqual([]);
    expect(
      missingScopes(
        ['pull_requests:write', 'checks:read', 'contents:read'],
        ['pull_requests:read', 'checks:read', 'contents:read'],
        'github_app',
      ),
    ).toEqual([]);
  });

  it('maps Linear scopes, overrides, delimiters, and verified token lifetimes', () => {
    expect(
      requiredScopes({
        provider: 'linear',
        client: 'oauth_app',
        features: { pulls: true, events: true, tools: true },
      }),
    ).toEqual(['read']);
    const rw = requiredScopes({
      provider: 'linear',
      client: 'oauth_app',
      features: { tools: true },
      writeAccess: true,
    });
    expect(rw).toEqual(['read', 'write']);
    expect(formatScopeParam('linear', rw)).toBe('read,write');
    expect(formatScopeParam('github', ['repo', 'read:org'])).toBe('repo read:org');
    expect(
      requiredScopes({
        provider: 'github',
        client: 'oauth_app',
        features: { events: true },
        overrides: { events: ['admin:repo_hook'] },
      }),
    ).toEqual(['admin:repo_hook']);
    expect(unionScopes(['read:org'], ['repo', 'read:org'])).toEqual(['read:org', 'repo']);
    expect(missingScopes(['repo'], ['repo', 'admin:repo_hook'])).toEqual(['admin:repo_hook']);
    expect(INTEGRATION_TOKEN_LIFETIMES.github_oauth_app.expires).toBe(false);
    expect(INTEGRATION_TOKEN_LIFETIMES.github_app.accessSeconds).toBe(28_800);
    expect(INTEGRATION_TOKEN_LIFETIMES.github_app.refreshSeconds).toBe(15_897_600);
    expect(INTEGRATION_TOKEN_LIFETIMES.linear.accessSeconds).toBe(86_400);
    expect(INTEGRATION_TOKEN_LIFETIMES.linear.refreshSeconds).toBe(2_592_000);
  });
});
