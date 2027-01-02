import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { logger } from '@librechat/data-schemas';
import { createTestIdentity } from './certificate.helper';
import { createIdentityStore } from './identity';

describe('signing identity', () => {
  const good = createTestIdentity();
  let folder: string;
  let paths: { key: string; chain: string };
  let logs: string[];

  const write = async (key: string, chain: string) => {
    await fs.writeFile(paths.key, key);
    await fs.writeFile(paths.chain, chain);
  };

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'signing-'));
    paths = { key: path.join(folder, 'private.key'), chain: path.join(folder, 'chain.pem') };
    logs = [];
    const record = (entry: unknown) => {
      logs.push(String(entry));
      return logger;
    };
    jest.spyOn(logger, 'error').mockImplementation(record);
    jest.spyOn(logger, 'warn').mockImplementation(record);
  });

  afterEach(async () => {
    await fs.rm(folder, { recursive: true, force: true });
  });

  const other = createTestIdentity();
  const expired = createTestIdentity(-10, -1);
  const future = createTestIdentity(5, 90);
  it.each([
    ['unreadable', null],
    ['invalid_certificate', { key: good.key, chain: 'nothing' }],
    ['invalid_key', { key: 'nothing', chain: good.chain }],
    ['mismatch', { key: other.key, chain: good.chain }],
    ['expired', expired],
    ['not_yet_valid', future],
  ])('reports %s once, without the path or contents, and signs nothing', async (code, files) => {
    if (files) {
      await write(files.key, files.chain);
    }
    const store = createIdentityStore(
      () => paths,
      async () => true,
    );

    await expect(store.load()).resolves.toBeNull();
    await expect(store.load()).resolves.toBeNull();
    expect(logs).toEqual([expect.stringContaining(`(${code})`)]);
    expect(logs[0]).not.toContain(folder);
    expect(logs[0]).not.toContain('BEGIN');
  });

  it('warns once from 30 days before expiry', async () => {
    const soon = createTestIdentity(-60, 20);
    await write(soon.key, soon.chain);
    const store = createIdentityStore(
      () => paths,
      async () => true,
    );

    await store.load();
    await expect(store.load()).resolves.toMatchObject({ alg: 'es256' });
    expect(logs).toEqual([expect.stringContaining('expires in 20 day(s)')]);
  });

  it('keeps the last good pair through a half-finished renewal and then takes the new one', async () => {
    await write(good.key, good.chain);
    const store = createIdentityStore(
      () => paths,
      async () => true,
    );
    await store.load();

    await write(other.key, good.chain);
    await expect(store.load()).resolves.toMatchObject({ key: good.key });
    await write(other.key, other.chain);
    await expect(store.load()).resolves.toMatchObject({ key: other.key });
    expect(logs).toEqual([expect.stringContaining('(mismatch)')]);
  });

  it('tries a replacement once and keeps the last good pair when it cannot sign', async () => {
    const trials: string[] = [];
    await write(good.key, good.chain);
    const store = createIdentityStore(
      () => paths,
      async ({ key }) => {
        trials.push(key);
        return key === good.key || 'certificate_refused';
      },
    );
    await store.load();
    await write(other.key, other.chain);

    await expect(store.load()).resolves.toMatchObject({ key: good.key });
    await expect(store.load()).resolves.toMatchObject({ key: good.key });
    expect(trials).toEqual([good.key, other.key]);
    expect(logs).toEqual([
      expect.stringMatching(/Keeping the previous certificate.*\(unsuitable_certificate\)/),
    ]);
  });

  it('stops using a pair without an answer once it turns out that it cannot sign', async () => {
    const answers = ['timeout', 'certificate_refused'] as const;
    let trials = 0;
    await write(good.key, good.chain);
    const store = createIdentityStore(
      () => paths,
      async () => answers[trials++],
    );

    await expect(store.load()).resolves.toMatchObject({ key: good.key });
    await expect(store.load()).resolves.toBeNull();
    await expect(store.load()).resolves.toBeNull();
    expect(logs).toEqual([
      expect.stringMatching(/Signing with an unchecked certificate.*\(timeout\)/),
      expect.stringMatching(/Images are not signed.*\(unsuitable_certificate\)/),
    ]);
  });

  it('reports a replacement it could not check once, and asks again until there is an answer', async () => {
    const answers: (true | 'timeout' | 'worker_stopped' | 'certificate_refused')[] = [
      true,
      'timeout',
      'worker_stopped',
      true,
    ];
    await write(good.key, good.chain);
    const store = createIdentityStore(
      () => paths,
      async () => answers.shift() ?? 'certificate_refused',
    );
    await store.load();
    await write(other.key, other.chain);

    await expect(store.load()).resolves.toMatchObject({ key: good.key });
    await expect(store.load()).resolves.toMatchObject({ key: good.key });
    await expect(store.load()).resolves.toMatchObject({ key: other.key });
    expect(answers).toEqual([]);
    expect(logs).toEqual([
      expect.stringMatching(/Keeping the previous certificate.*could not be checked \(timeout\)/),
    ]);
    expect(logs[0]).not.toContain(folder);
    expect(logs[0]).not.toContain('BEGIN');
  });

  it('reports each replacement that cannot be used', async () => {
    await write(good.key, good.chain);
    const store = createIdentityStore(
      () => paths,
      async ({ key }) => key === good.key || 'certificate_refused',
    );
    await store.load();

    for (const [age, bad] of [other, createTestIdentity()].entries()) {
      await write(bad.key, bad.chain);
      /* Writes in quick succession can share a time, which real renewals do not. */
      await fs.utimes(paths.chain, age + 1, age + 1);
      await expect(store.load()).resolves.toMatchObject({ key: good.key });
      await expect(store.load()).resolves.toMatchObject({ key: good.key });
    }
    expect(logs).toHaveLength(2);
  });

  it('checks a renewed pair once for concurrent callers and never hands out the old certificate afterwards', async () => {
    const trials: string[] = [];
    let releaseFirstTrial: (() => void) | undefined;
    await write(good.key, good.chain);
    const store = createIdentityStore(
      () => paths,
      async ({ key }) => {
        trials.push(key);
        if (key === good.key) {
          await new Promise<void>((resolve) => {
            releaseFirstTrial = resolve;
          });
        } else {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return true;
      },
    );

    const first = store.load();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await write(other.key, other.chain);
    const renewed = Promise.all(Array.from({ length: 5 }, () => store.load()));
    releaseFirstTrial?.();

    await expect(first).resolves.toMatchObject({ key: good.key });
    await expect(renewed).resolves.toEqual(
      Array(5).fill(expect.objectContaining({ key: other.key })),
    );
    expect(trials).toEqual([good.key, other.key]);
  });
});
