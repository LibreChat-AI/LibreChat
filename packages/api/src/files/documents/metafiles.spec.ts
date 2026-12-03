import JSZip from 'jszip';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

const buildZip = async (files: Record<string, Buffer | string>): Promise<Buffer> => {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) {
    zip.file(name, data);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
};

describe('metafiles', () => {
  const emf = buildEmf();

  test('fixture converts with emfMetafileConverter', async () => {
    const ab = emf.buffer.slice(emf.byteOffset, emf.byteOffset + emf.byteLength);
    const svg = await emfMetafileConverter.toSvg(ab as ArrayBuffer, {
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
    const started = Date.now();
    const map = await extractPptxMetafileSvgs(
      await buildZip({ 'ppt/media/image1.emf': hostile, 'ppt/media/image2.emf': ok }),
      { converter: emfMetafileConverter },
    );
    expect(Object.keys(map)).toEqual([metafileKey(ok.toString('base64'))]);
    expect(Date.now() - started).toBeLessThan(2000);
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
    const now = jest.spyOn(Date, 'now');
    now
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(10_000);
    try {
      const map = await extractPptxMetafileSvgs(pptx, { converter: emfMetafileConverter });
      expect(Object.keys(map)).toEqual([metafileKey(emf.toString('base64'))]);
    } finally {
      now.mockRestore();
    }
  });

  test('aborts a stalled async converter when maxConvertMs expires', async () => {
    const pptx = await buildZip({ 'ppt/media/image1.emf': emf });
    const stalled: MetafileConverter = {
      toSvg: () => new Promise<string | null>(() => undefined),
    };
    const started = Date.now();
    const map = await extractPptxMetafileSvgs(pptx, {
      converter: stalled,
      limits: { maxConvertMs: 40 },
    });
    expect(map).toEqual({});
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('terminates a worker blocked in synchronous CPU work when timeoutMs expires', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'emf-worker-timeout-'));
    const workerPath = path.join(dir, 'spin.cjs');
    await writeFile(
      workerPath,
      "const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => { while (true) {} });",
    );
    try {
      const converter = createWorkerMetafileConverter(workerPath);
      const ab = emf.buffer.slice(emf.byteOffset, emf.byteOffset + emf.byteLength);
      const started = Date.now();
      const svg = await converter.toSvg(ab as ArrayBuffer, {
        idPrefix: 'spin-',
        maxRecords: 100,
        maxCanvasDimension: 2048,
        timeoutMs: 60,
      });
      expect(svg).toBeNull();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('METAFILE_KEY_JS matches metafileKey', () => {
    const fn = new Function('return (' + METAFILE_KEY_JS + ')')() as (s: string) => string;
    for (const s of ['', 'abc', Buffer.alloc(52500, 7).toString('base64')]) {
      expect(fn(s)).toBe(metafileKey(s));
    }
  });
});
