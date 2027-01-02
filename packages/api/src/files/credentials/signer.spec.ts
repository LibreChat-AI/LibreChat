import os from 'node:os';
import sharp from 'sharp';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ImageSigner, SignRequest } from './signer';
import type { ImageSource } from './signing-worker';
import { createTestIdentity, createTestStamp } from './certificate.helper';
import { createIdentityStore } from './identity';
import { createImageSigner } from './signer';
import { readRecord } from './record.helper';
import { splitChain } from './cose';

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

  it('retries a concurrent time-stamped sibling across consecutive timeouts and drops nearly-expired ones', async () => {
    const stamped = (image: number[], timeoutMs = 5000) =>
      signer
        .sign(
          { ...request(image[0]), image: Buffer.from(image), timestampUrl: 'http://127.0.0.1:1' },
          timeoutMs,
        )
        .then((result) => (result.ok ? result.image[0] : result.code));
    const first = await stamped([QUICK]);
    const [stuck1, shortSibling, stuck2, sibling] = await Promise.all([
      stamped([HANG], 300),
      stamped([HANG], 700),
      stamped([HANG], 1200),
      stamped([SLOW, 14], 5000),
    ]);

    expect(stuck1).toBe('timeout');
    expect(shortSibling).toBe('queue_timeout');
    expect(stuck2).toBe('timeout');
    expect(sibling).toEqual(expect.any(Number));
    expect(sibling).not.toBe(first);
  });

  it('retries a concurrent sibling one at a time after a worker crash', async () => {
    const stamped = (mode: number, timeoutMs = 5000) =>
      signer
        .sign({ ...request(mode), timestampUrl: 'http://127.0.0.1:1' }, timeoutMs)
        .then((result) => (result.ok ? result.image[0] : result.code));
    const [crashed, sibling] = await Promise.all([stamped(CRASH), stamped(SLOW)]);

    expect(crashed).toBe('worker_stopped');
    expect(sibling).toEqual(expect.any(Number));
  });

  it('starts a smaller waiting image once a blocking large image at the front expires', async () => {
    const stamped = (image: number[], timeoutMs: number, original?: Buffer) =>
      signer
        .sign(
          {
            ...request(image[0]),
            image: Buffer.from(image),
            original,
            timestampUrl: 'http://127.0.0.1:1',
          },
          timeoutMs,
        )
        .then((result) => (result.ok ? result.image[0] : result.code));
    await stamped([QUICK], 5000);
    const [running, large, small] = await Promise.all([
      stamped([SLOW, 15], 5000),
      stamped([QUICK], 300, Buffer.alloc(96 * 1024 * 1024)),
      stamped([QUICK], 900),
    ]);

    expect(large).toBe('queue_timeout');
    expect(small).toEqual(expect.any(Number));
    expect(running).toEqual(expect.any(Number));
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
  let signer: ImageSigner;
  afterEach(() => signer.close());

  const sign = async (extra: Partial<SignRequest> = {}) => {
    const image = await sharp({
      create: { width: 64, height: 64, channels: 3, background: '#4080c0' },
    })
      .png()
      .toBuffer();
    const result = await signer.sign(
      { ...request(QUICK), image, original: image, originalType: 'image/png', ...extra },
      10_000,
    );
    if (!result.ok) {
      throw new Error(result.code);
    }
    return result;
  };

  it('signs an image so that any later change shows', async () => {
    signer = createImageSigner(built, async () => ({ ...identity, key, chain }));
    const { image } = await sign();
    await expect(readRecord(image)).resolves.toMatchObject({
      state: 'Valid',
      actions: ['c2pa.created'],
    });

    const damaged = Buffer.from(image);
    damaged[damaged.length - 20] ^= 1;
    await expect(readRecord(damaged)).resolves.toMatchObject({ state: 'Invalid' });
  });

  describe.each([
    ['without edits', []],
    ['with an edit', [{ action: 'c2pa.addedText', description: 'Visible label added' }]],
  ])('an image %s', (_edits, actions) => {
    it.each<[string, string[], number, { recorded?: true; area?: true; source?: ImageSource }]>([
      ['is new', ['c2pa.created'], 1, {}],
      ['has an original with a record of its own', ['c2pa.opened'], 2, { recorded: true }],
      ['has an original without a record', ['c2pa.opened'], 1, { source: 'returned' }],
      ['is an area edit', ['c2pa.opened', 'c2pa.placed'], 2, { recorded: true, area: true }],
    ])(
      'states every action itself when it %s',
      async (_case, first, records, { recorded, area, source = 'generated' }) => {
        signer = createImageSigner(built, async () => ({ ...identity, key, chain }));
        const original = recorded ? { original: (await sign()).image } : {};
        const parent = area && { parent: { data: original.original, type: 'image/png' } };
        const { image } = await sign({ ...original, ...parent, source, actions });

        const record = await readRecord(image);
        expect(record).toMatchObject({ state: 'Valid', records, gathered: [] });
        expect(record.actionLists).toEqual([
          {
            created: true,
            complete: false,
            actions: [...first, ...actions.map(({ action }) => action)],
          },
        ]);
      },
    );
  });

  it('says that a certificate chain does not fit in a signature', async () => {
    const [leaf, authority] = splitChain(chain);
    const long = [leaf, ...Array<string>(80).fill(authority)].join('\n');
    signer = createImageSigner(built, async () => ({ ...identity, key, chain: long }));

    await expect(sign()).rejects.toThrow('chain_too_long');
  });

  it('signs with an RSA key', async () => {
    const leaf = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsa = createTestIdentity(-1, 90, { leaf });
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'rsa-'));
    try {
      const paths = {
        key: path.join(folder, 'private.key'),
        chain: path.join(folder, 'chain.pem'),
      };
      await fs.writeFile(paths.key, rsa.key);
      await fs.writeFile(paths.chain, rsa.chain);
      signer = createImageSigner(
        built,
        createIdentityStore(
          () => paths,
          async () => true,
        ).load,
      );
      const { image } = await sign();

      await expect(readRecord(image)).resolves.toMatchObject({
        state: 'Valid',
        algorithm: 'Ps256',
      });
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  const stampWith = async (answer: (query: Buffer) => Buffer) => {
    const server = createServer(async (req, res) => {
      const query: Buffer[] = [];
      for await (const chunk of req) {
        query.push(chunk);
      }
      res.end(answer(Buffer.concat(query)));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      signer = createImageSigner(built, async () => ({ ...identity, key, chain }));
      const { image, stamp } = await sign({ timestampUrl: `http://127.0.0.1:${port}` });
      const { state, stampedAt } = await readRecord(image);
      return { image, stamp, state, stampedAt };
    } finally {
      server.close();
    }
  };

  it('puts the time from the time stamp server into the record', async () => {
    const at = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
    const { stamp, state, stampedAt } = await stampWith((query) => createTestStamp(query, at));

    expect({ stamp, state }).toEqual({ stamp: true, state: 'Valid' });
    expect(Date.parse(stampedAt ?? '')).toBe(at);
  });

  it.each([
    ['cannot be read', () => Buffer.from('300a30030201003003020105', 'hex')],
    [
      'belongs to other data',
      (query: Buffer) => {
        const other = Buffer.from(query);
        other[query.length - 20] ^= 1;
        return createTestStamp(other, Date.now());
      },
    ],
  ])('leaves out a time stamp that %s and reports it as failed', async (_case, answer) => {
    const { image, stamp, state } = await stampWith(answer);

    expect({ stamp, state }).toEqual({ stamp: false, state: 'Valid' });
    expect(image.includes('sigTst2')).toBe(false);
  });

  it('time-stamps 10 concurrent images when the time stamp service takes 1.5 s', async () => {
    const at = Math.floor(Date.now() / 1000) * 1000;
    const server = createServer(async (req, res) => {
      const query: Buffer[] = [];
      for await (const chunk of req) {
        query.push(chunk);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      res.end(createTestStamp(Buffer.concat(query), at));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      signer = createImageSigner(built, async () => ({ ...identity, key, chain }));
      const image = await sharp({
        create: { width: 64, height: 64, channels: 3, background: '#4080c0' },
      })
        .png()
        .toBuffer();
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          signer.sign(
            {
              ...request(QUICK),
              image,
              original: image,
              originalType: 'image/png',
              timestampUrl: `http://127.0.0.1:${port}`,
            },
            10_000,
          ),
        ),
      );

      expect(results.map((result) => (result.ok ? result.stamp : result.code))).toEqual(
        Array(10).fill(true),
      );
      const first = results[0];
      if (!first.ok) {
        throw new Error(first.code);
      }
      const { state, stampedAt } = await readRecord(first.image);
      expect(state).toBe('Valid');
      expect(Date.parse(stampedAt ?? '')).toBe(at);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('budgets the time stamp from the parent deadline after worker start and hashing', async () => {
    let arrivedMs = 0;
    let startedAt = 0;
    let onAbort: ((ms: number) => void) | undefined;
    const aborted = new Promise<number>((resolve) => {
      onAbort = resolve;
    });
    const server = createServer((req, _res) => {
      arrivedMs = performance.now() - startedAt;
      req.on('close', () => onAbort?.(performance.now() - startedAt));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      signer = createImageSigner(built, async () => ({ ...identity, key, chain }));
      const image = await sharp({
        create: { width: 1860, height: 1860, channels: 3, background: '#4080c0' },
      })
        .png({ compressionLevel: 0 })
        .toBuffer();
      startedAt = performance.now();
      const result = await signer.sign(
        {
          ...request(QUICK),
          image,
          original: image,
          originalType: 'image/png',
          timestampUrl: `http://127.0.0.1:${port}`,
        },
        3_000,
      );
      const abortedMs = await aborted;

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.stamp).toBe(false);
      }
      expect(arrivedMs).toBeGreaterThan(0);
      expect(abortedMs - arrivedMs).toBeLessThan(1_500 - arrivedMs / 4 + 50);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
