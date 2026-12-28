import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { MetafileConvertOptions } from './metafiles';
import { createThreadMetafileConverter } from './thread';

const options: MetafileConvertOptions = {
  idPrefix: 'a-',
  maxRecords: 10,
  maxCanvasDimension: 10,
  timeoutMs: 5000,
};
const READY = `const { parentPort } = require('node:worker_threads'); parentPort.postMessage({ ready: true });`;

describe('createThreadMetafileConverter', () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'metafile-thread-'));
  });
  afterAll(() => rm(directory, { recursive: true, force: true }));

  async function converter(name: string, source: string) {
    const file = path.join(directory, `${name}.cjs`);
    await writeFile(file, source);
    return createThreadMetafileConverter(file);
  }

  it('converts several pictures in one session', async () => {
    const { openSession } = await converter(
      'echo',
      `${READY} parentPort.on('message', ({ bytes, idPrefix }) =>
        parentPort.postMessage({ ok: true, svg: idPrefix + bytes.byteLength }));`,
    );
    const session = await openSession?.({ timeoutMs: 5000 });
    expect(await session?.toSvg(new ArrayBuffer(3), options)).toBe('a-3');
    expect(await session?.toSvg(new ArrayBuffer(4), options)).toBe('a-4');
    expect(session?.alive).toBe(true);
    await session?.close();
    expect(session?.alive).toBe(false);
    expect(await session?.toSvg(new ArrayBuffer(4), options)).toBeNull();
  });

  it('keeps the session after a picture that cannot be converted', async () => {
    const { openSession } = await converter(
      'refuse',
      `${READY} parentPort.on('message', () => parentPort.postMessage({ ok: false }));`,
    );
    const session = await openSession?.({ timeoutMs: 5000 });
    expect(await session?.toSvg(new ArrayBuffer(3), options)).toBeNull();
    expect(session?.alive).toBe(true);
    await session?.close();
  });

  it('ends a thread that does not yield, by time or by abort', async () => {
    const { openSession } = await converter(
      'busy',
      `${READY} parentPort.on('message', () => { for (;;); });`,
    );
    const slow = await openSession?.({ timeoutMs: 5000 });
    expect(await slow?.toSvg(new ArrayBuffer(3), { ...options, timeoutMs: 50 })).toBeNull();
    expect(slow?.alive).toBe(false);

    const controller = new AbortController();
    const aborted = await openSession?.({ timeoutMs: 5000 });
    const pending = aborted?.toSvg(new ArrayBuffer(3), { ...options, signal: controller.signal });
    controller.abort();
    expect(await pending).toBeNull();
    expect(aborted?.alive).toBe(false);
  });

  it('ends a thread that takes too much memory', async () => {
    const { openSession } = await converter(
      'hungry',
      `${READY} parentPort.on('message', () => {
        const held = [];
        for (;;) held.push(Buffer.alloc(1024 * 1024, 1));
      });`,
    );
    const session = await openSession?.({ timeoutMs: 5000 });
    expect(await session?.toSvg(new ArrayBuffer(3), { ...options, timeoutMs: 30_000 })).toBeNull();
    expect(session?.alive).toBe(false);
  });

  it('gives no session for a thread that fails or does not start in time', async () => {
    const broken = await converter('broken', `throw new Error('broken');`);
    const silent = await converter('silent', `setInterval(() => {}, 1000);`);
    expect(await broken.openSession?.({ timeoutMs: 5000 })).toBeNull();
    expect(await silent.openSession?.({ timeoutMs: 50 })).toBeNull();
    expect(await broken.toSvg(new ArrayBuffer(3), options)).toBeNull();
  });

  it('reports a thread that crashes on a picture', async () => {
    const { openSession } = await converter(
      'crash',
      `${READY} parentPort.on('message', () => { throw new Error('crash'); });`,
    );
    const session = await openSession?.({ timeoutMs: 5000 });
    expect(await session?.toSvg(new ArrayBuffer(3), options)).toBeNull();
    expect(session?.alive).toBe(false);
  });
});
