import type { IPluginAuth, IToken } from '@librechat/data-schemas';

process.env.CREDS_KEY = process.env.CREDS_KEY ?? 'c'.repeat(64);

/** Loaded in `beforeAll`: the crypto module reads the key when it loads. */
let encryptCredential: typeof import('~/crypto/credentials').encryptCredential;
let getSavedUserVars: typeof import('./saved').getSavedUserVars;

beforeAll(async () => {
  ({ encryptCredential } = await import('~/crypto/credentials'));
  ({ getSavedUserVars } = await import('./saved'));
});

const SERVER = 'team-docs';

/** One row per user, so a read for the wrong user would answer with the wrong value. */
async function store(rows: Array<{ userId: string; authField: string; value: string }>) {
  const saved = await Promise.all(
    rows.map(async (row) => ({ ...row, value: await encryptCredential(row.value) })),
  );
  return async ({ userId }: { userId: string }) =>
    saved.filter((row) => row.userId === userId) as unknown as IPluginAuth[];
}

const findToken = async () => null;

describe('getSavedUserVars', () => {
  it('returns a value only for a variable marked as not sensitive, and only to its user', async () => {
    const findPluginAuthsByKeys = await store([
      { userId: 'ada', authField: 'WORKSPACE', value: 'acme-docs' },
      { userId: 'ada', authField: 'TOKEN', value: 'ada-secret' },
      { userId: 'ada', authField: 'UNMARKED', value: 'ada-unmarked' },
      { userId: 'bob', authField: 'WORKSPACE', value: 'bob-docs' },
    ]);
    const config = {
      requiresOAuth: false,
      customUserVars: {
        WORKSPACE: { title: 'Workspace', description: '', sensitive: false },
        TOKEN: { title: 'Token', description: '', sensitive: true },
        UNMARKED: { title: 'Unmarked', description: '' },
      },
    };
    const read = (userId: string) =>
      getSavedUserVars({ userId, serverName: SERVER, config, findToken, findPluginAuthsByKeys });

    await expect(read('ada')).resolves.toEqual({
      signedIn: false,
      authValues: { WORKSPACE: 'acme-docs' },
      authValueFlags: { WORKSPACE: true, TOKEN: true, UNMARKED: true },
    });
    await expect(read('bob')).resolves.toEqual({
      signedIn: false,
      authValues: { WORKSPACE: 'bob-docs' },
      authValueFlags: { WORKSPACE: true, TOKEN: false, UNMARKED: false },
    });
  });

  it('leaves out a stored value whose variable is no longer declared', async () => {
    const findPluginAuthsByKeys = await store([
      { userId: 'ada', authField: 'OLD', value: 'left-over' },
    ]);
    const saved = await getSavedUserVars({
      userId: 'ada',
      serverName: SERVER,
      findToken,
      findPluginAuthsByKeys,
      config: { requiresOAuth: false, customUserVars: { NEW: { title: 'New', description: '' } } },
    });
    expect(saved).toEqual({ signedIn: false, authValues: {}, authValueFlags: { NEW: false } });
  });

  it('counts blank and unreadable values as unset', async () => {
    const blank = await encryptCredential('   ');
    const saved = await getSavedUserVars({
      userId: 'ada',
      serverName: SERVER,
      findToken,
      findPluginAuthsByKeys: async () =>
        [
          { authField: 'BLANK', value: blank },
          { authField: 'BROKEN', value: 'v3:00:not-a-ciphertext' },
        ] as unknown as IPluginAuth[],
      config: {
        requiresOAuth: false,
        customUserVars: {
          BLANK: { title: 'Blank', description: '', sensitive: false },
          BROKEN: { title: 'Broken', description: '', sensitive: false },
        },
      },
    });
    expect(saved.authValueFlags).toEqual({ BLANK: false, BROKEN: false });
    expect(saved.authValues).toEqual({});
  });

  it('throws when the store cannot be read', async () => {
    await expect(
      getSavedUserVars({
        userId: 'ada',
        serverName: SERVER,
        findToken,
        findPluginAuthsByKeys: async () => {
          throw new Error('unavailable');
        },
        config: { customUserVars: { TOKEN: { title: 'Token', description: '' } } },
      }),
    ).rejects.toThrow('unavailable');
  });

  it.each([
    ['an access token', 'mcp_oauth', `mcp:${SERVER}`, true],
    ['only a refresh token', 'mcp_oauth_refresh', `mcp:${SERVER}:refresh`, true],
    ['a token of another server', 'mcp_oauth', 'mcp:calendar', false],
  ])('reads the sign-in from %s', async (_name, type, identifier, expected) => {
    const saved = await getSavedUserVars({
      userId: 'ada',
      serverName: SERVER,
      config: { requiresOAuth: true },
      findPluginAuthsByKeys: async () => [],
      findToken: async (query) =>
        query.type === type && query.identifier === identifier
          ? ({ expiresAt: new Date(0) } as IToken)
          : null,
    });
    expect(saved.signedIn).toBe(expected);
  });
});
