import { createDiscordManagementService } from './service';

function fixture() {
  const deps = {
    applications: { configure: jest.fn(), credentials: jest.fn(), read: jest.fn() },
    guilds: { read: jest.fn(), identify: jest.fn(), connect: jest.fn(), disconnect: jest.fn() },
    states: { start: jest.fn(), consume: jest.fn(), cancel: jest.fn() },
    provider: {
      authorizationURL: jest.fn(),
      exchangeGuild: jest.fn(),
      verifyApplication: jest.fn(),
    },
    canManage: jest.fn().mockResolvedValue(true),
    settings: async () => ({ enabled: true, flowLifetimeMs: 60000, applicationClaimTtlMs: 60000 }),
    encrypt: jest.fn(),
    decrypt: jest.fn(),
    logError: jest.fn(),
  };
  return { deps, service: createDiscordManagementService(deps) };
}
const principal = { id: 'operator' };
const applicationId = '123456789012345678';

it('rejects malformed installation IDs before reading credentials or writing diagnostics', async () => {
  const { service, deps } = fixture();
  await expect(
    service.start(principal, { applicationId, installationId: 'abc' }, 'a'.repeat(43)),
  ).resolves.toEqual({ ok: false, error: { code: 'invalid_input' } });
  expect(deps.applications.read).not.toHaveBeenCalled();
  expect(deps.logError).not.toHaveBeenCalled();
});

it('stops credential publication when management permission changes during verification', async () => {
  const { service, deps } = fixture();
  deps.applications.credentials.mockResolvedValue(null);
  deps.provider.verifyApplication.mockImplementation(async () => {
    deps.canManage.mockResolvedValue(false);
    return {
      ok: true,
      value: { applicationId, name: 'Bot', botUserId: applicationId, publicKey: 'ab'.repeat(32) },
    };
  });
  await expect(
    service.configure(principal, {
      applicationId,
      botToken: 'test-bot',
      clientSecret: 'test-secret',
    }),
  ).resolves.toEqual({ ok: false, error: { code: 'forbidden' } });
  expect(deps.provider.verifyApplication).toHaveBeenCalledTimes(1);
  expect(deps.applications.configure).not.toHaveBeenCalled();
  expect(deps.encrypt).not.toHaveBeenCalled();
});
