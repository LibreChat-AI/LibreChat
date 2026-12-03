import JSZip from 'jszip';
import path from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import type { MetafileConverter } from './metafiles';
import {
  METAFILE_KEY_JS,
  extractPptxMetafileSvgs,
  isPptxMetafileEntry,
  metafileKey,
  withinRecordBudget,
} from './metafiles';
import {
  buildEmf,
  buildEmfWithRecords,
  buildWmf,
  buildWmfWithRecords,
} from './__tests__/emf.helper';
import { createWorkerMetafileConverter, emfMetafileConverter } from './emf';

const fixtureWorkerPath = path.join(__dirname, '__fixtures__', 'emf-test-worker.cjs');
const holdReadyWorkerPath = path.join(__dirname, '__fixtures__', 'emf-hold-ready-worker.cjs');
const crashBootWorkerPath = path.join(__dirname, '__fixtures__', 'emf-crash-boot-worker.cjs');

const buildZip = async (files: Record<string, Buffer | string>): Promise<Buffer> => {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) {
    zip.file(name, data);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
};

const toArrayBuffer = (buf: Buffer): ArrayBuffer =>
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;

function waitForChannelMessage(channel: BroadcastChannel, expected: string): Promise<void> {
  return new Promise((resolve) => {
    channel.onmessage = (event) => {
      if ((event as { data?: unknown }).data === expected) {
        channel.onmessage = () => undefined;
        resolve();
      }
    };
  });
}

describe('metafiles', () => {
  const emf = buildEmf();

  test('fixture converts with emfMetafileConverter', async () => {
    const svg = await emfMetafileConverter.toSvg(toArrayBuffer(emf), {
      idPrefix: 'x-',
      maxRecords: 10_000,
      maxCanvasDimension: 2048,
      timeoutMs: 5000,
    });
    expect(svg).toContain('<svg');
  });

  test('extracts only convertible emf/wmf entries, keyed by base64 hash', async () => {
    const pptx = await buildZip({
      'ppt/media/image1.emf': emf,
      'ppt/media/image2.png': Buffer.from([1, 2, 3]),
      'ppt/media/logo.emf': emf,
      'ppt/media/image3.emf': Buffer.from('garbage bytes that are not an emf'),
    });
    const map = await extractPptxMetafileSvgs(pptx, { converter: emfMetafileConverter });
    expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
    const value = Object.values(map)[0];
    expect(value.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(
      Buffer.from(value.slice('data:image/svg+xml;base64,'.length), 'base64').toString(),
    ).toContain('<svg');
  });

  test('converts a .wmf entry', async () => {
    const wmf = buildWmf();
    const map = await extractPptxMetafileSvgs(await buildZip({ 'ppt/media/image1.wmf': wmf }), {
      converter: emfMetafileConverter,
    });
    expect(Object.keys(map)).toEqual([metafileKey(wmf.toString('base64'))]);
  });

  test('skips a metafile over the record budget without converting it', async () => {
    const hostile = buildEmfWithRecords(10_001);
    const ok = buildEmfWithRecords(100);
    expect(withinRecordBudget(hostile)).toBe(false);
    expect(withinRecordBudget(ok)).toBe(true);
    const toSvg = jest.fn(emfMetafileConverter.toSvg);
    const map = await extractPptxMetafileSvgs(
      await buildZip({ 'ppt/media/image1.emf': hostile, 'ppt/media/image2.emf': ok }),
      { converter: { prepare: emfMetafileConverter.prepare, toSvg } },
    );
    expect(toSvg).toHaveBeenCalledTimes(1);
    expect(Object.keys(map)).toEqual([metafileKey(ok.toString('base64'))]);
  });

  test('counts 6-byte WMF records accurately against the record budget', () => {
    expect(withinRecordBudget(buildWmfWithRecords(10_000))).toBe(true);
    expect(withinRecordBudget(buildWmfWithRecords(10_001))).toBe(false);
  });

  test('identifies pptx metafile entry paths case-insensitively', () => {
    expect(isPptxMetafileEntry('ppt/media/image1.emf')).toBe(true);
    expect(isPptxMetafileEntry('ppt/media/image2.WMF')).toBe(true);
    expect(isPptxMetafileEntry('ppt/media/image3.EMF')).toBe(true);
    expect(isPptxMetafileEntry('ppt/media/logo.emf')).toBe(false);
    expect(isPptxMetafileEntry('ppt/media/image1.png')).toBe(false);
    expect(isPptxMetafileEntry('ppt/media/image1.emf/')).toBe(false);
  });

  test('skips a metafile over the per-file byte cap', async () => {
    const wmf = buildWmf();
    const pptx = await buildZip({
      'ppt/media/image2.wmf': wmf,
      'ppt/media/image9.emf': Buffer.alloc(512 * 1024 + 1),
    });
    const map = await extractPptxMetafileSvgs(pptx, { converter: emfMetafileConverter });
    expect(Object.keys(map)).toEqual([metafileKey(wmf.toString('base64'))]);
  });

  test('uses caller-supplied converter and configured limits', async () => {
    const customSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    const toSvg = jest.fn<
      ReturnType<MetafileConverter['toSvg']>,
      Parameters<MetafileConverter['toSvg']>
    >(async () => customSvg);
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    const map = await extractPptxMetafileSvgs(pptx, {
      converter: { toSvg },
      limits: { maxRecords: 500, maxCanvasDimension: 1024 },
    });
    expect(toSvg).toHaveBeenCalledWith(expect.any(ArrayBuffer), {
      idPrefix: 'lc-mf0-',
      maxRecords: 500,
      maxCanvasDimension: 1024,
      timeoutMs: expect.any(Number),
      signal: expect.any(AbortSignal),
    });
    expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
    expect(
      await extractPptxMetafileSvgs(pptx, {
        converter: { toSvg },
        limits: { maxEntries: 0 },
      }),
    ).toEqual({});
    expect(toSvg).toHaveBeenCalledTimes(1);
  });

  test('resolves {} for a non-zip buffer', async () => {
    await expect(
      extractPptxMetafileSvgs(Buffer.from('not a zip'), { converter: emfMetafileConverter }),
    ).resolves.toEqual({});
  });

  test('stops converting once the time budget is spent', async () => {
    const blue = Buffer.from(emf);
    blue.writeInt32LE(0x000000ff, 108 + 16);
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf, 'ppt/media/image2.emf': blue });
    let clock = 0;
    const toSvg = jest.fn(async () => {
      clock = 10_000;
      return '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    });
    const map = await extractPptxMetafileSvgs(pptx, {
      converter: { toSvg },
      now: () => clock,
    });
    expect(toSvg).toHaveBeenCalledTimes(1);
    expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
  });

  test('excludes converter.prepare() duration from the maxConvertMs budget', async () => {
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    let clock = 0;
    const prepare = jest.fn(async () => {
      clock = 10_000;
      return true;
    });
    const toSvg = jest.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    const map = await extractPptxMetafileSvgs(pptx, {
      converter: { prepare, toSvg },
      limits: { maxConvertMs: 1000 },
      now: () => clock,
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(toSvg).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.objectContaining({ timeoutMs: 1000 }),
    );
    expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
  });

  test('aborts a stalled async converter when maxConvertMs expires', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    let capturedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const stalled: MetafileConverter = {
      toSvg: (_bytes, opts) => {
        capturedSignal = opts.signal;
        markStarted();
        return new Promise<string | null>(() => undefined);
      },
    };
    try {
      const pending = extractPptxMetafileSvgs(pptx, {
        converter: stalled,
        limits: { maxConvertMs: 40 },
      });
      await started;
      jest.advanceTimersByTime(40);
      await expect(pending).resolves.toEqual({});
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('excludes cold worker startup from options.timeoutMs', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const gate = new BroadcastChannel('lc-emf-test-hold-ready');
    const booted = waitForChannelMessage(gate, 'booted');
    const converter = createWorkerMetafileConverter(holdReadyWorkerPath);
    try {
      const pending = converter.toSvg(toArrayBuffer(emf), {
        idPrefix: 'ok-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 50,
      });
      await booted;
      /* Advance well past timeoutMs while the worker is still booting. */
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
      gate.postMessage('release');
      await expect(pending).resolves.toBe('<svg data-n="1"/>');
    } finally {
      gate.close();
      await converter.close();
      jest.useRealTimers();
    }
  });

  test('reuses a warm worker across conversions and recovers after a worker crash', async () => {
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    try {
      const opts = { maxRecords: 100, maxCanvasDimension: 2048, timeoutMs: 5000 };
      await expect(converter.toSvg(toArrayBuffer(emf), { ...opts, idPrefix: 'ok-' })).resolves.toBe(
        '<svg data-n="1"/>',
      );
      await expect(converter.toSvg(toArrayBuffer(emf), { ...opts, idPrefix: 'ok-' })).resolves.toBe(
        '<svg data-n="2"/>',
      );
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, idPrefix: 'crash-' }),
      ).resolves.toBeNull();
      await expect(converter.toSvg(toArrayBuffer(emf), { ...opts, idPrefix: 'ok-' })).resolves.toBe(
        '<svg data-n="1"/>',
      );
    } finally {
      await converter.close();
    }
  });

  test('fails cleanly when the worker crashes during startup', async () => {
    const converter = createWorkerMetafileConverter(crashBootWorkerPath);
    try {
      await expect(converter.prepare()).resolves.toBe(false);
      await expect(
        extractPptxMetafileSvgs(await buildZip({ 'ppt/media/image1.emf': emf }), { converter }),
      ).resolves.toEqual({});
    } finally {
      await converter.close();
    }
  });

  test('terminates a worker blocked in synchronous CPU work when timeoutMs expires', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const gateName = `emf-spin-${Date.now()}-${Math.random()}`;
    const gate = new BroadcastChannel(gateName);
    const spinning = waitForChannelMessage(gate, 'spinning');
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    try {
      const pending = converter.toSvg(toArrayBuffer(emf), {
        idPrefix: `spin:${gateName}`,
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 60,
      });
      await spinning;
      jest.advanceTimersByTime(60);
      await expect(pending).resolves.toBeNull();
      /* A fresh worker handles the next job after the spinning worker is killed. */
      await expect(
        converter.toSvg(toArrayBuffer(emf), {
          idPrefix: 'ok-',
          maxRecords: 100,
          maxCanvasDimension: 2048,
          timeoutMs: 5000,
        }),
      ).resolves.toBe('<svg data-n="1"/>');
    } finally {
      gate.close();
      await converter.close();
      jest.useRealTimers();
    }
  });

  test('METAFILE_KEY_JS matches metafileKey', () => {
    const fn = new Function('return (' + METAFILE_KEY_JS + ')')() as (s: string) => string;
    for (const s of ['', 'abc', Buffer.alloc(52500, 7).toString('base64')]) {
      expect(fn(s)).toBe(metafileKey(s));
    }
  });
});
