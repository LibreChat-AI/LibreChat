import JSZip from 'jszip';
import path from 'node:path';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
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
  buildEmfWithBitmap,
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

const childProcess = jest.requireActual<typeof import('node:child_process')>('node:child_process');

/** The process a converter starts next. */
function nextWorker(): Promise<ChildProcess> {
  const { fork } = childProcess;
  return new Promise((resolve) => {
    const spy = jest.spyOn(childProcess, 'fork').mockImplementationOnce((...args) => {
      spy.mockRestore();
      const worker = fork(...args);
      resolve(worker);
      return worker;
    });
  });
}

const isGone = ({ exitCode, signalCode }: ChildProcess): boolean =>
  exitCode !== null || signalCode !== null;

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
    const toSvg = jest.fn<
      ReturnType<MetafileConverter['toSvg']>,
      Parameters<MetafileConverter['toSvg']>
    >();
    const map = await extractPptxMetafileSvgs(
      await buildZip({ 'ppt/media/image1.emf': hostile, 'ppt/media/image2.emf': ok }),
      {
        converter: {
          openSession: async (opts) => {
            const session = await emfMetafileConverter.openSession!(opts);
            if (!session) {
              return null;
            }
            return {
              close: () => session.close(),
              toSvg: (bytes, convertOpts) => {
                toSvg(bytes, convertOpts);
                return session.toSvg(bytes, convertOpts);
              },
            };
          },
          toSvg: emfMetafileConverter.toSvg,
        },
      },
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
      maxSvgBytes: 256 * 1024,
      timeoutMs: expect.any(Number),
      signal: expect.any(AbortSignal),
      startupTimeoutMs: 10_000,
      maxIdleWorkers: 1,
      idleWorkerMs: 30_000,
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

  test('excludes converter.openSession() duration from the maxConvertMs budget', async () => {
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    let clock = 0;
    const toSvg = jest.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    const close = jest.fn(async () => undefined);
    const openSession = jest.fn(async () => {
      clock = 10_000;
      return { toSvg, close };
    });
    const map = await extractPptxMetafileSvgs(pptx, {
      converter: { openSession, toSvg },
      limits: { maxConvertMs: 1000 },
      now: () => clock,
    });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(toSvg).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.objectContaining({ timeoutMs: 1000 }),
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
  });

  test('excludes replacement session startup from maxConvertMs while bounding total startup by maxStartupMs', async () => {
    const blue = Buffer.from(emf);
    blue.writeInt32LE(0x000000ff, 108 + 16);
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf, 'ppt/media/image2.emf': blue });
    let clock = 0;
    let call = 0;
    const openSession = jest.fn(async (opts?: { timeoutMs?: number }) => {
      call++;
      if (call === 1) {
        expect(opts?.timeoutMs).toBe(5000);
        clock += 2000;
        let alive = true;
        return {
          get alive() {
            return alive;
          },
          toSvg: async () => {
            clock += 100;
            alive = false;
            return null;
          },
          close: async (): Promise<void> => undefined,
        };
      }
      /* Replacement sees only the remaining startup budget (5000 - 2000 = 3000 ms). */
      expect(opts?.timeoutMs).toBe(3000);
      clock += 2000;
      return {
        alive: true,
        toSvg: async (_b: ArrayBuffer, convertOpts: { timeoutMs: number }) => {
          /* Conversion budget still has 1000 - 100 = 900 ms (replacement startup excluded). */
          expect(convertOpts.timeoutMs).toBe(900);
          return '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
        },
        close: async (): Promise<void> => undefined,
      };
    });
    const map = await extractPptxMetafileSvgs(pptx, {
      converter: { openSession, toSvg: jest.fn(async () => null) },
      limits: { maxConvertMs: 1000, maxStartupMs: 5000 },
      now: () => clock,
    });
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(Object.keys(map)).toEqual([metafileKey(blue.toString('base64'))]);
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

  test('aborts stalled converter.openSession() when maxStartupMs expires', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    let capturedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const toSvg = jest.fn(async () => '<svg/>');
    const openSession = jest.fn((opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      markStarted();
      return new Promise<null>(() => undefined);
    });
    try {
      const pending = extractPptxMetafileSvgs(pptx, {
        converter: { openSession, toSvg },
        limits: { maxStartupMs: 80 },
      });
      await started;
      jest.advanceTimersByTime(80);
      await expect(pending).resolves.toEqual({});
      expect(capturedSignal?.aborted).toBe(true);
      expect(toSvg).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('excludes cold worker startup from maxConvertMs even when maxIdleWorkers is 0', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const started = nextWorker();
    const converter = createWorkerMetafileConverter(holdReadyWorkerPath);
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    try {
      const pending = extractPptxMetafileSvgs(pptx, {
        converter,
        limits: { maxConvertMs: 50, maxStartupMs: 10_000, maxIdleWorkers: 0 },
      });
      const worker = await started;
      await once(worker, 'message');
      /* Advance well past maxConvertMs (50 ms) while still within maxStartupMs (10 000 ms). */
      jest.advanceTimersByTime(5_000);
      await Promise.resolve();
      worker.send('release');
      const map = await pending;
      expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
    } finally {
      await converter.close();
      jest.useRealTimers();
    }
  });

  test('runs concurrent extractions with isolated sessions and trims surplus idle workers', async () => {
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    try {
      const [first, second] = await Promise.all([
        extractPptxMetafileSvgs(pptx, { converter, limits: { maxIdleWorkers: 1 } }),
        extractPptxMetafileSvgs(pptx, { converter, limits: { maxIdleWorkers: 1 } }),
      ]);
      expect(Object.keys(first)).toEqual([metafileKey(emf.toString('base64'))]);
      expect(Object.keys(second)).toEqual([metafileKey(emf.toString('base64'))]);
    } finally {
      await converter.close();
    }
  });

  test('excludes cold worker startup from options.timeoutMs', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const started = nextWorker();
    const converter = createWorkerMetafileConverter(holdReadyWorkerPath);
    try {
      const pending = converter.toSvg(toArrayBuffer(emf), {
        idPrefix: 'ok-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 50,
        startupTimeoutMs: 10_000,
      });
      const worker = await started;
      await once(worker, 'message');
      /* Advance well past timeoutMs (50 ms) while still within startupTimeoutMs (10 000 ms). */
      jest.advanceTimersByTime(5_000);
      await Promise.resolve();
      worker.send('release');
      await expect(pending).resolves.toBe('<svg data-n="1"/>');
    } finally {
      await converter.close();
      jest.useRealTimers();
    }
  });

  test('terminates a worker whose startup exceeds startupTimeoutMs', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const started = nextWorker();
    const converter = createWorkerMetafileConverter(holdReadyWorkerPath);
    try {
      const pending = converter.openSession({ timeoutMs: 200 });
      const worker = await started;
      await once(worker, 'message');
      jest.advanceTimersByTime(200);
      await expect(pending).resolves.toBeNull();
    } finally {
      await converter.close();
      jest.useRealTimers();
    }
  });

  test('respects configured maxIdleWorkers and idleWorkerMs retention limits', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    try {
      const opts = {
        idPrefix: 'ok-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 5000,
      };
      /* maxIdleWorkers: 0 tears down after every conversion (fresh worker each time). */
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, maxIdleWorkers: 0 }),
      ).resolves.toBe('<svg data-n="1"/>');
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, maxIdleWorkers: 0 }),
      ).resolves.toBe('<svg data-n="1"/>');

      /* Retained idle worker is reused within idleWorkerMs and reaped once it expires. */
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, maxIdleWorkers: 1, idleWorkerMs: 100 }),
      ).resolves.toBe('<svg data-n="1"/>');
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, maxIdleWorkers: 1, idleWorkerMs: 100 }),
      ).resolves.toBe('<svg data-n="2"/>');
      jest.advanceTimersByTime(100);
      await Promise.resolve();
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, maxIdleWorkers: 1, idleWorkerMs: 100 }),
      ).resolves.toBe('<svg data-n="1"/>');
    } finally {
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
      await expect(converter.openSession()).resolves.toBeNull();
      await expect(
        extractPptxMetafileSvgs(await buildZip({ 'ppt/media/image1.emf': emf }), { converter }),
      ).resolves.toEqual({});
    } finally {
      await converter.close();
    }
  });

  test('ends a process blocked in synchronous CPU work when timeoutMs expires', async () => {
    const started = nextWorker();
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    const opts = { maxRecords: 100, maxCanvasDimension: 2048 };
    try {
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, idPrefix: 'spin-', timeoutMs: 60 }),
      ).resolves.toBeNull();
      expect(isGone(await started)).toBe(true);
      await expect(
        converter.toSvg(toArrayBuffer(emf), { ...opts, idPrefix: 'ok-', timeoutMs: 5000 }),
      ).resolves.toBe('<svg data-n="1"/>');
    } finally {
      await converter.close();
    }
  });

  test('ends the process of a cancelled conversion', async () => {
    const started = nextWorker();
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    const controller = new AbortController();
    try {
      const session = await converter.openSession();
      const pending = session?.toSvg(toArrayBuffer(emf), {
        idPrefix: 'spin-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 60_000,
        signal: controller.signal,
      });
      controller.abort();
      /* Closing waits as well, so the next document finds the place free. */
      await session?.close();
      expect(isGone(await started)).toBe(true);
      await expect(pending).resolves.toBeNull();
    } finally {
      await converter.close();
    }
  });

  test('runs at most two processes at once', async () => {
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    try {
      const [first, second] = await Promise.all([converter.openSession(), converter.openSession()]);
      expect(first?.alive).toBe(true);
      expect(second?.alive).toBe(true);
      await expect(converter.openSession()).resolves.toBeNull();
      await first?.close();
      const third = await converter.openSession();
      expect(third?.alive).toBe(true);
    } finally {
      await converter.close();
    }
  });

  test('ends a running conversion when the server exits', async () => {
    const others = process.listeners('exit');
    const converter = createWorkerMetafileConverter(fixtureWorkerPath);
    const added = process.listeners('exit').filter((listener) => !others.includes(listener));
    try {
      const session = await converter.openSession();
      const pending = session?.toSvg(toArrayBuffer(emf), {
        idPrefix: 'spin-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 60_000,
      });
      added.forEach((listener) => listener.call(process, 0));
      await expect(pending).resolves.toBeNull();
    } finally {
      await converter.close();
    }
    expect(process.listeners('exit')).toEqual(others);
  });

  describe('memory of one conversion', () => {
    const patient = { maxConvertMs: 30_000, maxStartupMs: 60_000 };

    test('skips a picture that needs too much and converts the others', async () => {
      const large = buildEmfWithBitmap(8192);
      const wmf = buildWmf();
      const map = await extractPptxMetafileSvgs(
        await buildZip({
          'ppt/media/image1.emf': emf,
          'ppt/media/image2.emf': large,
          'ppt/media/image3.wmf': wmf,
        }),
        { converter: emfMetafileConverter, limits: patient },
      );
      expect(Object.keys(map)).toEqual([
        metafileKey(emf.toString('base64')),
        metafileKey(wmf.toString('base64')),
      ]);
    });

    test('keeps pictures with large bitmaps that fit, also many in a row', async () => {
      const pictures = Array.from({ length: 12 }, (_, i) => buildEmfWithBitmap(2048, i));
      const map = await extractPptxMetafileSvgs(
        await buildZip(
          Object.fromEntries(pictures.map((data, i) => [`ppt/media/image${i}.emf`, data])),
        ),
        { converter: emfMetafileConverter, limits: patient },
      );
      expect(Object.keys(map)).toEqual(
        pictures.map((data) => metafileKey(data.toString('base64'))),
      );
    });

    test('drops a result over maxSvgBytes before it reaches the server', async () => {
      const options = {
        idPrefix: 'x-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 5000,
      };
      await expect(
        emfMetafileConverter.toSvg(toArrayBuffer(emf), { ...options, maxSvgBytes: 100 }),
      ).resolves.toBeNull();
    });
  });

  test('METAFILE_KEY_JS matches metafileKey', () => {
    const fn = new Function('return (' + METAFILE_KEY_JS + ')')() as (s: string) => string;
    for (const s of ['', 'abc', Buffer.alloc(52500, 7).toString('base64')]) {
      expect(fn(s)).toBe(metafileKey(s));
    }
  });
});
