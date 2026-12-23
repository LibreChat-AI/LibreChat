import sharp from 'sharp';
import path from 'node:path';
import type { SignRequest } from './signer';
import { createTestIdentity } from './certificate.helper';
import { createImageSigner } from './signer';
import { readRecord } from './record.helper';

const stub = path.join(__dirname, '__fixtures__', 'stub-signing-worker.cjs');
const identity = { alg: 'es256' as const, key: '', chain: '', notAfter: Infinity };

const QUICK = 0;
const HANG = 1;
const CRASH = 2;
const SLOW = 3;

const request = (mode: number): SignRequest => ({
  image: Buffer.from([mode]),
  type: 'image/png',
  source: 'generated',
  actions: [],
  version: 'test',
});

describe('image signing queue', () => {
  const signer = createImageSigner(stub, async () => identity);
  afterAll(() => signer.close());

  const thread = async (mode: number, timeoutMs = 5000) => {
    const result = await signer.sign(request(mode), timeoutMs);
    return result.ok ? result.image[0] : result.code;
  };

  it('stops a worker that runs past the deadline and signs the next image on a new one', async () => {
    const first = await thread(QUICK);
    const [stuck, next] = await Promise.all([thread(HANG, 400), thread(QUICK)]);

    expect(stuck).toBe('timeout');
    expect(next).toEqual(expect.any(Number));
    expect(next).not.toBe(first);
  });

  it('replaces a worker that dies', async () => {
    await expect(thread(CRASH)).resolves.toBe('worker_stopped');
    await expect(thread(QUICK)).resolves.toEqual(expect.any(Number));
  });

  it('gives up on the last of 20 images when its turn does not come in time', async () => {
    const running = Array.from({ length: 2 }, () => thread(SLOW));
    const waiting = Array.from({ length: 18 }, () => thread(QUICK, 500));

    await expect(Promise.all(waiting)).resolves.toEqual(Array(18).fill('queue_timeout'));
    /* The image being signed meanwhile keeps its worker. */
    const [first, second] = await Promise.all(running);
    expect(first).toEqual(expect.any(Number));
    expect(second).toBe(first);
  });

  it('turns images away once 32 are waiting', async () => {
    const accepted = Array.from({ length: 33 }, () => thread(QUICK));

    await expect(thread(QUICK)).resolves.toBe('queue_full');
    await expect(Promise.all(accepted)).resolves.not.toContain('queue_full');
  });

  it('answers every open image when it closes and starts nothing afterwards', async () => {
    const closing = createImageSigner(stub, async () => identity);
    const open = [HANG, QUICK].map((mode) => closing.sign(request(mode), 60_000));

    await closing.close();

    const stopped = { ok: false, code: 'worker_stopped' };
    await expect(Promise.all(open)).resolves.toEqual([stopped, stopped]);
    await expect(closing.sign(request(QUICK), 5000)).resolves.toEqual(stopped);
  });
});

describe('built signing worker', () => {
  const built = path.join(
    path.dirname(require.resolve('@librechat/api')),
    'files/credentials/signing-worker.cjs',
  );
  const { key, chain } = createTestIdentity();

  it('signs an image so that any later change shows', async () => {
    const signer = createImageSigner(built, async () => ({ ...identity, key, chain }));
    try {
      const image = await sharp({
        create: { width: 64, height: 64, channels: 3, background: '#4080c0' },
      })
        .png()
        .toBuffer();
      const result = await signer.sign(
        { ...request(QUICK), image, original: image, originalType: 'image/png' },
        10_000,
      );
      if (!result.ok) {
        throw new Error(result.code);
      }
      await expect(readRecord(result.image)).resolves.toMatchObject({
        state: 'Valid',
        actions: ['c2pa.created'],
      });

      const damaged = Buffer.from(result.image);
      damaged[damaged.length - 20] ^= 1;
      await expect(readRecord(damaged)).resolves.toMatchObject({ state: 'Invalid' });
    } finally {
      await signer.close();
    }
  });
});
