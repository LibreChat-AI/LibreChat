import type { AppConfig } from '@librechat/data-schemas';
import type { PullRequestUserToken } from '~/pulls/handler';
import type { IntegrationTokenResult } from './service';
import { resolvePullRequestRecording, supportsIntegrationPulls } from '~/pulls/settings';
import { resolvePullRequestCapabilities } from '~/pulls/capabilities';
import { createIntegrationPullRequestToken } from './pulls';

const env = { GH_ID: 'client', GH_SECRET: 'secret' };
const integrations = {
  github: { oauthApp: { clientId: '${GH_ID}', clientSecret: '${GH_SECRET}' } },
} as AppConfig['integrations'];
const github = { provider: 'github', integrations } as const;

function setup(result: IntegrationTokenResult) {
  const service = {
    tokenFor: jest.fn(async () => result),
    reject: jest.fn(async () => undefined),
  };
  const fallback = Object.assign(
    jest.fn(async () => 'grant-token'),
    { reject: jest.fn(async () => undefined) },
  ) as unknown as PullRequestUserToken & { reject: jest.Mock };
  const read = createIntegrationPullRequestToken({
    service,
    env,
    fallback,
  });
  return { read, service, fallback };
}

const account = { id: 'acct-1' } as Extract<IntegrationTokenResult, { ok: true }>['account'];

describe('pull request lookups through GitHub integration accounts', () => {
  it('only replaces legacy sign-in on the configured pull request host', () => {
    const enterprise = { host: 'GHE.Example:443' };
    expect(supportsIntegrationPulls(enterprise, 'github.com')).toBe(false);
    expect(supportsIntegrationPulls(enterprise, 'ghe.example')).toBe(true);
    expect(supportsIntegrationPulls(undefined, 'ghe.example')).toBe(false);
    expect(supportsIntegrationPulls({ enabled: false }, 'github.com')).toBe(false);
  });

  it('enables sidebar lookups and lane recording with only the matching integration', () => {
    expect(resolvePullRequestCapabilities({ integrations }, env).pullRequestsEnabled).toBe(true);
    expect(resolvePullRequestRecording(undefined, env, integrations)).toEqual({
      enabled: true,
      host: 'github.com',
    });
    expect(resolvePullRequestRecording({ enabled: false }, env, integrations).enabled).toBe(false);
    expect(
      resolvePullRequestRecording({ host: 'git.example.org' }, env, integrations).enabled,
    ).toBe(false);
  });

  it("reads the default pulls account's token, and ends that grant when GitHub refuses it", async () => {
    const { read, service, fallback } = setup({ ok: true, account, token: 'account-token' });
    await expect(read('user-1', github)).resolves.toBe('account-token');
    await read.reject?.('user-1', github, 'account-token');
    expect(service.reject).toHaveBeenCalledWith(
      'user-1',
      'acct-1',
      expect.objectContaining({ host: 'github.com' }),
      'account-token',
    );
    expect(fallback.reject).not.toHaveBeenCalled();
  });

  it('keeps the pull request sign-in grant for users without a usable account', async () => {
    const none = setup({ ok: false, error: { code: 'not_connected' } });
    await expect(none.read('user-1', github)).resolves.toBe('grant-token');
    const stale = setup({ ok: false, error: { code: 'reconnect' } });
    await expect(stale.read('user-1', github)).resolves.toBe('grant-token');
    const unconfigured = setup({ ok: true, account, token: 'account-token' });
    await expect(unconfigured.read('user-1', {})).resolves.toBe('grant-token');
    expect(unconfigured.service.tokenFor).not.toHaveBeenCalled();
    const gitlab = setup({ ok: true, account, token: 'account-token' });
    await expect(gitlab.read('user-1', { ...github, provider: 'gitlab' })).resolves.toBe(
      'grant-token',
    );
  });

  it('reports an account mid-refresh as an outage instead of falling back', async () => {
    const { read, fallback } = setup({ ok: false, error: { code: 'pending' } });
    await expect(read('user-1', github)).rejects.toThrow();
    expect(fallback).not.toHaveBeenCalled();
  });
});
