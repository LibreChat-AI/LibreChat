import { Keyv } from 'keyv';
import type { ParsedServerConfig } from '~/mcp/types';
import { ServerConfigsCacheRedisAggregateKey } from './ServerConfigsCacheRedisAggregateKey';
import { getMCPServerGeneration } from '~/mcp/oauth/cleanup';
import { MCPServersRegistry } from '../MCPServersRegistry';
import { createSealer } from '~/crypto/sealer';
import { markSignInSecrets } from './seal';

const mockStore = new Map<string, string>();

jest.mock('~/cache', () => ({
  ...jest.requireActual('~/cache'),
  keyvRedisClient: null,
  standardCache: (namespace: string) => new Keyv({ store: mockStore, namespace }),
}));

/** Opens only with the key it was sealed with. */
const sealerOf = (key?: string) =>
  createSealer({
    key,
    encrypt: async (text) =>
      Buffer.from(JSON.stringify([key, Math.random(), text])).toString('base64'),
    decrypt: async (sealed) => {
      const [own, , text] = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8'));
      if (own !== key) throw new Error('bad decrypt');
      return text;
    },
  });
const sealer = sealerOf('key');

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
  /** Each process, and each start of one, has a store object of its own over the same Redis. */
  const open = (own = sealer) => new ServerConfigsCacheRedisAggregateKey('App-sealed', false, own);
  /** The run process, which has no key. */
  const keyless = () => new ServerConfigsCacheRedisAggregateKey('App-sealed', false, sealerOf());
  const stored = () => [...mockStore.values()].join('\n');

  beforeEach(() => mockStore.clear());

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

  it('does not cache a read that was still opening a server during an update', async () => {
    const own = sealerOf('key')!;
    const store = open(own);
    await store.add('notes', server);
    const updated = { ...server, url: 'https://mcp.example.com/updated' };
    const decrypt = own.open;
    jest.spyOn(own, 'open').mockImplementationOnce(async (value) => {
      await store.update('notes', updated);
      return decrypt(value);
    });
    await expect(store.get('notes')).resolves.toMatchObject(server);
    await expect(store.get('notes')).resolves.toMatchObject(updated);
  });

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
    expect(getMCPServerGeneration(markSignInSecrets('notes', server, sealer))).toBe(generation);

    const run = await keyless().get('notes');
    expect(getMCPServerGeneration(run!)).toBe(generation);
    expect(JSON.stringify(run)).not.toMatch(/client-secret|gate-secret/);
    expect(run?.oauth_headers).toMatchObject({ 'X-User': '{{LIBRECHAT_USER_ID}}' });
  });

  it('names the same server where it is filed under a key of its own', async () => {
    const inspected = markSignInSecrets('notes', server, sealer);
    await open().upsert('notes:4f2a', inspected);
    const read = await open().get('notes:4f2a');
    expect(getMCPServerGeneration(read!)).toBe(getMCPServerGeneration(inspected));
  });

  it('names another server once a secret is replaced', async () => {
    const generation = getMCPServerGeneration(markSignInSecrets('notes', server, sealer));
    const oauth = { ...server.oauth, client_secret: 'replaced' };
    const header = { ...server.oauth_headers, 'X-Gate': 'replaced' };
    for (const next of [
      { ...server, oauth },
      { ...server, oauth_headers: header },
    ]) {
      expect(getMCPServerGeneration(markSignInSecrets('notes', next, sealer))).not.toBe(generation);
    }
  });

  it('has different marks for equal secrets of two servers or two fields', () => {
    const same = { ...server, oauth_headers: { a: 'client-secret', b: 'client-secret' } };
    const marks = ['notes', 'other'].flatMap((name) => {
      const { clientSecret, oauthHeaders } = markSignInSecrets(name, same, sealer).secretMarks!;
      return [clientSecret, oauthHeaders?.a, oauthHeaders?.b];
    });
    expect(new Set(marks).size).toBe(6);
  });

  it('is gone, and not without its secret, where the sealed value does not open', async () => {
    await open().add('notes', server);
    await open().add('plain', { ...server, oauth: undefined, oauth_headers: undefined });
    const replaced = sealerOf('another key');
    await expect(open(replaced).get('notes')).resolves.toBeUndefined();
    await expect(open(replaced).get('plain')).resolves.toBeDefined();
    await expect(open(replaced).isReadable()).resolves.toBe(false);
  });
});

describe('a server from the config in both processes', () => {
  it('is still the one of librechat.yaml in the run process', async () => {
    mockStore.clear();
    await new ServerConfigsCacheRedisAggregateKey('App-sealed', false, sealer).add('notes', server);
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
