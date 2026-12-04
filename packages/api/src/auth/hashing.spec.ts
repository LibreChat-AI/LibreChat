import path from 'node:path';
import { hashSync } from 'bcryptjs';
import { logger } from '@librechat/data-schemas';
import { createHashPool } from './hashing';

const workerPath = path.join(
  path.dirname(require.resolve('@librechat/api')),
  'auth/hash-worker.cjs',
);

describe('bcrypt hash pool', () => {
  const pool = createHashPool(workerPath, 2);
  afterAll(async () => pool.close());

  it('hashes and verifies a secret', async () => {
    const hash = await pool.hash('correct horse', 4);

    await expect(pool.compare('correct horse', hash)).resolves.toBe(true);
    await expect(pool.compare('wrong horse', hash)).resolves.toBe(false);
  });

  it('verifies hashes written before the pool existed', async () => {
    await expect(pool.compare('legacy', hashSync('legacy', 4))).resolves.toBe(true);
  });

  it('hashes concurrent secrets on its workers without falling back to the main thread', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const fresh = createHashPool(workerPath, 2);
    try {
      const secrets = Array.from({ length: 4 }, (_, i) => `secret-${i}`);
      const hashes = await Promise.all(secrets.map((secret) => fresh.hash(secret, 4)));

      await expect(
        Promise.all(secrets.map((secret, i) => fresh.compare(secret, hashes[i]))),
      ).resolves.toEqual([true, true, true, true]);
      /* A fallback to the main thread always warns first. */
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await fresh.close();
    }
  });

  it('keeps the main thread free while a worker holds several hashes', async () => {
    const held = createHashPool(path.join(__dirname, '__fixtures__', 'held-hash-worker.cjs'), 1);
    try {
      const secrets = Array.from({ length: 4 }, (_, i) => `secret-${i}`);
      let settled = false;
      const hashes = Promise.all(secrets.map((secret) => held.hash(secret, 10))).finally(() => {
        settled = true;
      });
      /* The worker holds every job until released, so this turn runs with all four in flight. */
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);

      await held.hash('release', 10);
      await expect(hashes).resolves.toEqual(secrets);
    } finally {
      await held.close();
    }
  });

  it('finishes a job on the main thread when its worker dies, warning once', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const crashing = createHashPool(
      path.join(__dirname, '__fixtures__', 'crashing-hash-worker.cjs'),
      1,
    );
    try {
      const hash = await crashing.hash('secret', 4);

      await expect(crashing.compare('secret', hash)).resolves.toBe(true);
      await expect(crashing.compare('other', hash)).resolves.toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      await crashing.close();
    }
  });

  it('hashes on the main thread when the worker cannot start', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const missing = createHashPool(path.join(__dirname, '__fixtures__', 'missing-worker.cjs'), 1);
    try {
      const hash = await missing.hash('secret', 4);

      await expect(missing.compare('secret', hash)).resolves.toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      await missing.close();
    }
  });
});
