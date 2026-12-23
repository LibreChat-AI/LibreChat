import { PrincipalType } from 'librechat-data-provider';
import type { AccountErasureDeps } from './erasure';
import { eraseAccountData } from './erasure';

jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));

/** Account erasure over in-memory records; every other step succeeds and does nothing. */
function createDeps(keyRuns: Set<string>, configs: Set<string>): AccountErasureDeps {
  const steps: Partial<AccountErasureDeps> = {
    getFiles: async () => [],
    deleteStoredFiles: async () => ({ deletedFileIds: [], failedFileIds: [] }),
    findUserErasableMCPServers: async () => [],
    openCheckpointDeletion: async () => ({
      conversationIds: () => [],
      remember: async () => undefined,
      cleanup: async () => undefined,
      acknowledge: async () => undefined,
    }),
    deleteAllAgentKeyRuns: async (userId) => keyRuns.delete(userId),
    deleteConfig: async (type, id) => configs.delete(`${type}:${id}`),
  };
  return new Proxy(steps as AccountErasureDeps, {
    get: (target, key) => Reflect.get(target, key) ?? (async () => undefined),
  });
}

describe('eraseAccountData records', () => {
  it("removes the user's own grants in the account's tenant and the author's upload records", async () => {
    const grants = new Set(['user:user-1:t1', 'user:user-2:t1', 'role:user-1:t1']);
    const intents = new Set(['user-1', 'user-2']);
    const deps = new Proxy(createDeps(new Set(), new Set()), {
      get: (target, key) => {
        if (key === 'deleteGrantsForPrincipal') {
          return async (type: PrincipalType, id: string, { tenantId }: { tenantId?: string }) =>
            grants.delete(`${type}:${id}:${tenantId}`);
        }
        if (key === 'deleteUserSkillUploadIntents') {
          return async (userId: string) => intents.delete(userId);
        }
        return Reflect.get(target, key);
      },
    });

    await eraseAccountData({ userId: 'user-1', tenantId: 't1' }, deps);

    expect([...grants]).toEqual(['user:user-2:t1', 'role:user-1:t1']);
    expect([...intents]).toEqual(['user-2']);
  });

  it("removes the account's stored avatar", async () => {
    const avatars = new Set(['user-1', 'user-2']);
    const deps = createDeps(new Set(), new Set());

    await eraseAccountData(
      { userId: 'user-1' },
      new Proxy(deps, {
        get: (target, key) =>
          key === 'deleteAvatar'
            ? async () => void avatars.delete('user-1')
            : Reflect.get(target, key),
      }),
    );

    expect([...avatars]).toEqual(['user-2']);
  });

  it("removes the user's key runs and own config override, and nothing else", async () => {
    const keyRuns = new Set(['user-1', 'user-2']);
    const configs = new Set([
      `${PrincipalType.USER}:user-1`,
      `${PrincipalType.USER}:user-2`,
      `${PrincipalType.ROLE}:user-1`,
    ]);

    await eraseAccountData({ userId: 'user-1' }, createDeps(keyRuns, configs));

    expect([...keyRuns]).toEqual(['user-2']);
    expect([...configs]).toEqual([`${PrincipalType.USER}:user-2`, `${PrincipalType.ROLE}:user-1`]);
  });
});
