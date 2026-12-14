import {
  configSchema,
  integrationsConfigSchema,
  DEPLOYMENT_ONLY_CONFIG_PATHS,
  normalizeIntegrationHost,
} from './index';

describe('integrations configuration schema', () => {
  it('omits integrations by default and marks it deployment-only', () => {
    expect(configSchema.parse({ version: '1.3.19' }).integrations).toBeUndefined();
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS.integrations).toBe('operator');
  });

  it('parses provider env references, GHES/GitLab hosts, features, and deduplicated scopes', () => {
    const parsed = integrationsConfigSchema.parse({
      maxAccountsPerProvider: 3,
      revokeOnDisconnect: true,
      github: {
        host: 'github.example.com:8443',
        oauthApp: { clientId: '${GH_OAUTH_ID}', clientSecret: '${GH_OAUTH_SECRET}' },
        app: { clientId: '${GH_APP_ID}', clientSecret: '${GH_APP_SECRET}' },
        features: { pulls: true, events: false, tools: true },
        scopes: { events: ['admin:repo_hook', 'admin:org_hook', 'admin:repo_hook'] },
      },
      linear: {
        oauth: { clientId: '${LIN_ID}', clientSecret: '${LIN_SECRET}' },
        scopes: { tools: ['read'], toolsWrite: ['read', 'write'] },
      },
      gitlab: {
        host: 'gitlab.internal.example',
        oauth: { clientId: '${GL_ID}', clientSecret: '${GL_SECRET}' },
      },
      bitbucket: { oauth: { clientId: '${BB_ID}', clientSecret: '${BB_SECRET}' } },
    });

    expect(parsed.github?.scopes?.events).toEqual(['admin:repo_hook', 'admin:org_hook']);
    expect(parsed.github?.features?.events).toBe(false);
    expect(parsed.linear?.scopes?.toolsWrite).toEqual(['read', 'write']);
  });

  it('rejects literal secrets, URL hosts, whitespace in scopes, and unknown keys', () => {
    const bad = [
      { github: { oauthApp: { clientId: 'Iv1.literal', clientSecret: '${S}' } } },
      { github: { host: 'https://github.com/org' } },
      { github: { scopes: { events: ['admin:repo_hook repo'] } } },
      { github: { unknownKey: true } },
    ];
    for (const input of bad) {
      expect(integrationsConfigSchema.safeParse(input).success).toBe(false);
    }
  });

  it('normalizes hosts and restricts Linear and Bitbucket to cloud hosts', () => {
    expect(normalizeIntegrationHost('github')).toBe('github.com');
    expect(normalizeIntegrationHost('github', '  GitHub.Example.COM:443 ')).toBe(
      'github.example.com',
    );
    expect(normalizeIntegrationHost('gitlab', 'GitLab.Local:8443')).toBe('gitlab.local:8443');
    expect(normalizeIntegrationHost('linear')).toBe('linear.app');
    expect(normalizeIntegrationHost('linear', 'custom.linear.app')).toBeNull();
    expect(normalizeIntegrationHost('bitbucket', 'bitbucket.example.com')).toBeNull();
    expect(normalizeIntegrationHost('github', 'https://github.com')).toBeNull();
  });
});
