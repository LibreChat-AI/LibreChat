import { Keyv } from 'keyv';
import type { ParsedServerConfig } from '~/mcp/types';
import { ServerConfigsCacheRedisAggregateKey } from './ServerConfigsCacheRedisAggregateKey';
import { getMCPServerGeneration } from '~/mcp/oauth/cleanup';
import { MCPServersRegistry } from '../MCPServersRegistry';
import { markSignInSecrets } from './seal';

const mockStore = new Map<string, string>();

jest.mock('~/cache', () => ({
  ...jest.requireActual('~/cache'),
  keyvRedisClient: null,
  standardCache: (namespace: string) => new Keyv({ store: mockStore, namespace }),
}));

/** Opens only with the key it was sealed with. */
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: jest.fn(async (value: string) =>
    Buffer.from(JSON.stringify([process.env.CREDS_KEY, Math.random(), value])).toString('base64'),
  ),
  decryptV2: jest.fn(async (sealed: string) => {
    const [key, , value] = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8'));
    if (key !== process.env.CREDS_KEY) throw new Error('bad decrypt');
    return value;
  }),
}));

const server: ParsedServerConfig = {
  type: 'streamable-http',
  url: 'https://mcp.example.com/mcp',
  source: 'yaml',
  headers: { 'X-Team': 'needed to connect' },
  oauth: {
    client_id: 'client-1',
    client_secret: 'client-secret',
    token_url: 'https://login.example.com/token',
    authorization_url: 'https://login.example.com/authorize',
  },
  oauth_headers: { 'X-Gate': 'gate-secret', 'X-User': '{{LIBRECHAT_USER_ID}}' },
};

describe('the shared copy of an inspected server', () => {
  const key = process.env.CREDS_KEY;
  /** Each process, and each start of one, has a store object of its own over the same Redis. */
  const open = () => new ServerConfigsCacheRedisAggregateKey('App-sealed', false);
  const stored = () => [...mockStore.values()].join('\n');

  beforeEach(() => {
    process.env.CREDS_KEY = 'ab'.repeat(32);
    mockStore.clear();
  });
  afterAll(() => {
    if (key === undefined) delete process.env.CREDS_KEY;
    else process.env.CREDS_KEY = key;
  });

  it.each(['add', 'upsert'] as const)(
    'holds what only a sign-in sends sealed after %s, and gives it back',
    async (write) => {
      await open()[write]('notes', server);
      expect(stored()).toContain('needed to connect');
      expect(stored()).toContain('{{LIBRECHAT_USER_ID}}');
      expect(stored()).not.toContain('client-secret');
      expect(stored()).not.toContain('gate-secret');
      await expect(open().get('notes')).resolves.toMatchObject(server);
      await expect(open().isReadable()).resolves.toBe(true);
    },
  );

  it('keeps them sealed through every other write', async () => {
    const store = open();
    await store.add('notes', { ...server, inspectionFailed: true });
    const { updatedAt } = (await store.get('notes'))!;
    await store.replaceStub('notes', server, updatedAt);
    await store.patch('notes', { resolvedInstructions: 'Read me' });
    await store.update('other', server).catch(() => undefined);
    await store.update('notes', (await store.get('notes'))!);
    expect(stored()).not.toContain('client-secret');
    expect(stored()).not.toContain('gate-secret');
    await expect(open().get('notes')).resolves.toMatchObject(server);
  });

  it('names the same server at every start, on every replica and in the run process', async () => {
    await open().add('notes', server);
    const first = await open().get('notes');
    const generation = getMCPServerGeneration(first!);

    mockStore.clear();
    await open().add('notes', server);
    const replica = await open().get('notes');
    expect(getMCPServerGeneration(replica!)).toBe(generation);
    /** A server that was just inspected here has not been read back from the store. */
    expect(getMCPServerGeneration(markSignInSecrets('notes', server))).toBe(generation);

    delete process.env.CREDS_KEY;
    const run = await open().get('notes');
    expect(getMCPServerGeneration(run!)).toBe(generation);
    expect(JSON.stringify(run)).not.toMatch(/client-secret|gate-secret/);
    expect(run?.oauth_headers).toMatchObject({ 'X-User': '{{LIBRECHAT_USER_ID}}' });
  });

  it('names the same server where it is filed under a key of its own', async () => {
    const inspected = markSignInSecrets('notes', server);
    await open().upsert('notes:4f2a', inspected);
    const read = await open().get('notes:4f2a');
    expect(getMCPServerGeneration(read!)).toBe(getMCPServerGeneration(inspected));
  });

  it('names another server once a secret is replaced', async () => {
    const generation = getMCPServerGeneration(markSignInSecrets('notes', server));
    const oauth = { ...server.oauth, client_secret: 'replaced' };
    const header = { ...server.oauth_headers, 'X-Gate': 'replaced' };
    for (const next of [
      { ...server, oauth },
      { ...server, oauth_headers: header },
    ]) {
      expect(getMCPServerGeneration(markSignInSecrets('notes', next))).not.toBe(generation);
    }
  });

  it('has different marks for equal secrets of two servers or two fields', () => {
    const same = { ...server, oauth_headers: { a: 'client-secret', b: 'client-secret' } };
    const marks = ['notes', 'other'].flatMap((name) => {
      const { clientSecret, oauthHeaders } = markSignInSecrets(name, same).secretMarks!;
      return [clientSecret, oauthHeaders?.a, oauthHeaders?.b];
    });
    expect(new Set(marks).size).toBe(6);
  });

  it('is gone, and not without its secret, where the sealed value does not open', async () => {
    await open().add('notes', server);
    await open().add('plain', { ...server, oauth: undefined, oauth_headers: undefined });
    process.env.CREDS_KEY = 'cd'.repeat(32);
    await expect(open().get('notes')).resolves.toBeUndefined();
    await expect(open().get('plain')).resolves.toBeDefined();
    await expect(open().isReadable()).resolves.toBe(false);
  });
});

describe('a server from the config in both processes', () => {
  const key = process.env.CREDS_KEY;
  afterEach(() => {
    if (key === undefined) delete process.env.CREDS_KEY;
    else process.env.CREDS_KEY = key;
  });

  it('is still the one of librechat.yaml in the run process', async () => {
    process.env.CREDS_KEY = 'ab'.repeat(32);
    mockStore.clear();
    await new ServerConfigsCacheRedisAggregateKey('App-sealed', false).add('notes', server);
    delete process.env.CREDS_KEY;
    const { cacheConfig } = jest.requireActual('~/cache');
    const usesRedis = cacheConfig.USE_REDIS;
    cacheConfig.USE_REDIS = true;
    try {
      const registry = new MCPServersRegistry(
        jest.requireActual('mongoose'),
        null,
        undefined,
        undefined,
        undefined,
        true,
      );
      registry.setYamlServerOptions({ notes: server });
      await expect(registry.ensureConfigServers({ notes: server })).resolves.toEqual({});
    } finally {
      cacheConfig.USE_REDIS = usesRedis;
    }
  });
});
