import path from 'node:path';
import type { CheckOptions, DraftChecker } from './checker';
import type { DraftJob } from './draft';
import { createDraftChecker, draftWorkerPath } from './checker';

const fixture = path.join(__dirname, '__fixtures__', 'worker.cjs');
/** The same, on a server so busy that a process needs three seconds to start. */
const slowFixture = path.join(__dirname, '__fixtures__', 'slow-worker.cjs');

const job = (extra: Partial<DraftJob>): DraftJob => ({
  files: [],
  edits: [],
  sources: new Map(),
  fileSize: 2 * 1024 * 1024,
  ...extra,
});
const file = (name: string, content = ''): DraftJob => job({ files: [{ path: name, content }] });
const passed = { ok: true, files: [], unchecked: [] };
const refused = (code: string): object => ({ ok: false, error: { code } });

/** Longer than a test may take, so that only what the test is about can end a call. */
const patient = { timeoutMs: 60_000 };

describe('createDraftChecker', () => {
  let checker: DraftChecker;
  /** Likewise for the start of a process. */
  const run = (content: DraftJob, options?: CheckOptions) =>
    checker.run(content, { startMs: 60_000, ...options });
  afterEach(() => checker.close());

  it('ends a call that takes too long, then serves the next one', async () => {
    checker = createDraftChecker(fixture, { timeoutMs: 4000 });
    await expect(run(file('loop'))).resolves.toEqual(refused('check_failed'));
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('does not count the start of a process against the content', async () => {
    checker = createDraftChecker(slowFixture, { timeoutMs: 2000 });
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('answers busy when a process does not start in time', async () => {
    checker = createDraftChecker(slowFixture, { ...patient, maxConcurrent: 1 });
    await expect(run(file('go'), { startMs: 500 })).resolves.toEqual(refused('busy'));
    await expect(run(file('go'), { startMs: 500 })).resolves.toEqual(refused('busy'));
  });

  it('answers busy at the limit and frees the place afterwards', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 1 });
    const controller = new AbortController();
    const first = run(file('wait'), { signal: controller.signal });
    await expect(run(file('go'))).resolves.toEqual(refused('busy'));
    controller.abort();
    await expect(first).rejects.toThrow('cancelled');
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('survives a call that runs out of memory', async () => {
    checker = createDraftChecker(fixture, { ...patient, heapMb: 32 });
    await expect(run(file('memory'))).resolves.toEqual(refused('check_failed'));
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('hands over none of its environment', async () => {
    process.env.CHECKER_SECRET = 'secret';
    checker = createDraftChecker(fixture, patient);
    const result = await run(file('env'));
    delete process.env.CHECKER_SECRET;
    expect(result).toMatchObject({
      ok: true,
      unchecked: expect.not.arrayContaining(['CHECKER_SECRET']),
    });
  });

  it('rejects when the worker cannot be started', async () => {
    checker = createDraftChecker(path.join(__dirname, 'missing.cjs'), patient);
    await expect(run(file('go'))).rejects.toThrow('stopped unexpectedly');
  });

  it('rejects when the process crashes, without its message', async () => {
    checker = createDraftChecker(fixture, patient);
    await expect(run(file('crash'))).rejects.toThrow(/^The artifact check stopped unexpectedly$/);
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('stops when the run is cancelled', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 1 });
    const controller = new AbortController();
    const running = run(file('wait'), { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow('cancelled');
    await expect(run(file('go'), { signal: controller.signal })).rejects.toThrow('aborted');
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('takes nothing after it was closed', async () => {
    checker = createDraftChecker(fixture);
    await checker.close();
    await expect(run(file('go'))).resolves.toEqual(refused('busy'));
  });

  describe('with the built worker', () => {
    beforeEach(() => {
      checker = createDraftChecker(draftWorkerPath(), patient);
    });

    it('returns edited and new files together', async () => {
      const files = [{ path: 'b.js', content: 'b();' }];
      const edits = [{ path: 'a.js', old_text: '1', new_text: '2' }];
      const sources = new Map([['a.js', 'a(1);']]);
      await expect(run(job({ files, edits, sources }))).resolves.toEqual({
        ok: true,
        files: [...files, { path: 'a.js', content: 'a(2);' }],
        unchecked: [],
      });
    });

    it('checks what an edit leaves behind', async () => {
      const edits = [{ path: 'a.js', old_text: ')', new_text: '' }];
      const sources = new Map([['a.js', 'a(1);']]);
      await expect(run(job({ edits, sources }))).resolves.toMatchObject({
        ok: false,
        error: { code: 'syntax_error', errors: [{ path: 'a.js', line: 1, column: 4 }] },
      });
    });

    /** Within every limit on size and number of edits, and more than the memory of one call. */
    it('survives the largest edit it can be asked for', async () => {
      const text = `${'x(1);\r\n'.repeat(299_000)}END`;
      const sources = new Map(Array.from({ length: 10 }, (_, i) => [`${i}.txt`, text]));
      const edits = Array.from(sources.keys(), (path) => ({
        path,
        old_text: 'END',
        new_text: 'DONE',
      }));
      checker = createDraftChecker(draftWorkerPath(), { ...patient, heapMb: 48 });
      await expect(run(job({ edits, sources }))).resolves.toEqual(refused('check_failed'));
      const small = { edits: edits.slice(0, 1), sources: new Map([['0.txt', 'END']]) };
      await expect(run(job(small))).resolves.toMatchObject({ ok: true });
    });

    it('keeps the main thread free while it works', async () => {
      let ticks = 0;
      const timer = setInterval(() => ticks++, 1);
      const result = await run(file('a.js', 'a(1);\n'.repeat(80_000)));
      clearInterval(timer);
      expect(result.ok).toBe(true);
      expect(ticks).toBeGreaterThan(5);
    });
  });
});
