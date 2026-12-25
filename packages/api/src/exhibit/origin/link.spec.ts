import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { promises as fs } from 'node:fs';
import type { AppConfig } from '@librechat/data-schemas';
import type { OriginMountDeps } from './mount';
import type { OriginEnv } from './link';
import { createViewLinks, createSlotLinks } from './link';
import { createArtifactMount } from './mount';
import { createViewTokens } from './token';

const HOST = 'artifacts.example.com';
const OWN = 'c3'.repeat(32);
const OLDER = 'd4'.repeat(32);
/** The default that `.env.example` carried up to v0.8.7. */
const RETIRED = 'f34be427ebb29de8d88c107a71546019685ed8b241d8f2ed00c3df97ad2566f0';
const reader = '64b7f0c2a1d3e4f5a6b7c8d9';
const grant = { artifactId: 'a'.repeat(32), version: 1, userId: reader, credentials: 0 };
const errors = jest.fn();

let root: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-link-'));
  await fs.mkdir(path.join(root, 'exhibit'));
  await fs.writeFile(
    path.join(root, 'exhibit/manifest.json'),
    JSON.stringify({ 'src/exhibit/reader/main.tsx': { file: 'main-1.js' } }),
  );
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));
beforeEach(() => errors.mockClear());

const config = (): AppConfig =>
  ({
    exhibits: { enabled: true, origin: { url: `https://${HOST}` } },
    paths: { dist: root, publicPath: path.resolve(__dirname, '../../../../../client/public') },
  }) as unknown as AppConfig;

const envOf = (keys: OriginEnv): OriginEnv => ({
  DOMAIN_CLIENT: 'https://chat.example.com',
  ...keys,
});

/** Opens a private artifact of `reader` by an address that was signed with `key`. */
async function open(keys: OriginEnv, key: string): Promise<request.Response> {
  const app = express();
  const page = { path: 'index.html', content: '<h1>Private</h1>', mimeType: 'text/html' };
  const deps = {
    env: envOf(keys),
    db: {
      getUserById: async () => ({ _id: reader, role: 'USER' }),
      getRoleByName: async () => ({ permissions: { ARTIFACTS: { USE: true } } }),
      getServedArtifact: async () => ({
        id: 'one',
        kind: 'html',
        title: 'Private',
        entry: page.path,
        version: 1,
        files: [page],
      }),
      getServedContent: async () => page,
    },
    check: async () => ({ ok: true }),
    isBanned: async () => false,
    getAppConfig: async () => config(),
    loadConfig: async () => config(),
    logger: { error: errors },
  } as unknown as OriginMountDeps;
  await createArtifactMount(deps)(app, config());
  const token = createViewTokens({ current: key })?.sign(grant).token;
  return request(app)
    .get(`/exhibit/${token}/files/index.html`)
    .set({ Host: HOST, 'Sec-Fetch-Dest': 'iframe' });
}

describe('the keys that artifact addresses are accepted with', () => {
  it.each([
    ['a key of its own', { CREDS_KEY: OWN }, OWN],
    ['the previous key after a change', { CREDS_KEY: OWN, CREDS_KEY_PREVIOUS: OLDER }, OLDER],
    [
      'its own key beside a retired previous one',
      { CREDS_KEY: OWN, CREDS_KEY_PREVIOUS: RETIRED },
      OWN,
    ],
  ])('opens an address signed with %s', async (_name, keys, key) => {
    expect((await open(keys, key)).text).toContain('<h1>Private</h1>');
  });

  it.each([
    ['as the current key', { CREDS_KEY: RETIRED }],
    ['as the current key, in capitals', { CREDS_KEY: RETIRED.toUpperCase() }],
    ['as the previous key', { CREDS_KEY: OWN, CREDS_KEY_PREVIOUS: RETIRED }],
    ['as both keys', { CREDS_KEY: RETIRED, CREDS_KEY_PREVIOUS: RETIRED }],
    ['while no key is set', {}],
  ])('opens nothing signed with a retired default %s', async (_name, keys) => {
    const response = await open(keys, RETIRED);
    expect(response.status).toBe(404);
    expect(response.text).not.toContain('<h1>Private</h1>');
  });
});

describe('a retired default as the key', () => {
  const env = envOf({ CREDS_KEY: RETIRED });

  it('gives no address, for a page or for a place inside one', () => {
    const shown = { kind: 'html', entry: 'index.html', files: [] } as never;
    const slot = { ...grant, slot: 'chart', expires: Date.now() + 60_000, outer: grant };

    expect(createViewLinks(env)(grant, config())).toBeNull();
    expect(createSlotLinks(env).address(slot, shown, config())).toBeNull();
    expect(createViewLinks(envOf({ CREDS_KEY: OWN }))(grant, config())).not.toBeNull();
  });

  it('says in the log what to change', async () => {
    await open({ CREDS_KEY: RETIRED }, RETIRED);

    expect(errors).toHaveBeenCalledWith(expect.stringContaining('retired default'));
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('openssl rand -hex 32'));
  });
});
