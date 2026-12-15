import v8 from 'node:v8';
import path from 'node:path';
import type { DraftChecker } from './checker';
import type { DraftJob } from './draft';
import { createDraftChecker, draftWorkerPath } from './checker';

const fixture = path.join(__dirname, '__fixtures__', 'worker.cjs');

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

const heapFlag = '--max-old-space-size';
/** The heap size this process was started with, or V8's value for none. */
const heapSize =
  [process.env.NODE_OPTIONS, ...process.execArgv]
    .join(' ')
    .match(/--max[-_]old[-_]space[-_]size=(\d+)/)?.[1] ?? '0';

describe('createDraftChecker', () => {
  let checker: DraftChecker;
  afterEach(() => checker.close());

  it('ends a call that takes too long, then serves the next one', async () => {
    checker = createDraftChecker(fixture, { timeoutMs: 2000 });
    await expect(checker.run(file('wait'))).resolves.toEqual(refused('check_timeout'));
    await expect(checker.run(file('go'))).resolves.toEqual(passed);
  });

  it('answers busy at the limit and frees the place afterwards', async () => {
    checker = createDraftChecker(fixture, { timeoutMs: 2000, maxConcurrent: 1 });
    const first = checker.run(file('wait'));
    await expect(checker.run(file('go'))).resolves.toEqual(refused('busy'));
    await first;
    await expect(checker.run(file('go'))).resolves.toEqual(passed);
  });

  /**
   * V8 lets the process's `--max-old-space-size` replace a worker's own heap limit. CI sets it to
   * 6 GB, and filling that raced the time limit. Without the flag the checker's own limit applies.
   */
  describe('without a heap size set for the process', () => {
    beforeEach(() => v8.setFlagsFromString(`${heapFlag}=0`));
    afterEach(() => v8.setFlagsFromString(`${heapFlag}=${heapSize}`));

    it('reports running out of memory', async () => {
      checker = createDraftChecker(fixture, { timeoutMs: 14_000 });
      await expect(checker.run(file('memory'))).resolves.toEqual(refused('check_failed'));
      await expect(checker.run(file('go'))).resolves.toEqual(passed);
    });
  });

  it('rejects when the thread crashes, without its message', async () => {
    checker = createDraftChecker(fixture);
    await expect(checker.run(file('crash'))).rejects.toThrow(
      /^The artifact check stopped unexpectedly$/,
    );
    await expect(checker.run(file('go'))).resolves.toEqual(passed);
  });

  it('stops when the run is cancelled', async () => {
    checker = createDraftChecker(fixture, { maxConcurrent: 1 });
    const controller = new AbortController();
    const running = checker.run(file('wait'), controller.signal);
    controller.abort();
    await expect(running).rejects.toThrow('cancelled');
    await expect(checker.run(file('go'), controller.signal)).rejects.toThrow('aborted');
    await expect(checker.run(file('go'))).resolves.toEqual(passed);
  });

  it('takes nothing after it was closed', async () => {
    checker = createDraftChecker(fixture);
    await checker.close();
    await expect(checker.run(file('go'))).resolves.toEqual(refused('busy'));
  });

  describe('with the built worker', () => {
    beforeEach(() => {
      checker = createDraftChecker(draftWorkerPath(), { timeoutMs: 10_000 });
    });

    it('returns edited and new files together', async () => {
      const files = [{ path: 'b.js', content: 'b();' }];
      const edits = [{ path: 'a.js', old_text: '1', new_text: '2' }];
      const sources = new Map([['a.js', 'a(1);']]);
      await expect(checker.run(job({ files, edits, sources }))).resolves.toEqual({
        ok: true,
        files: [...files, { path: 'a.js', content: 'a(2);' }],
        unchecked: [],
      });
    });

    it('checks what an edit leaves behind', async () => {
      const edits = [{ path: 'a.js', old_text: ')', new_text: '' }];
      const sources = new Map([['a.js', 'a(1);']]);
      await expect(checker.run(job({ edits, sources }))).resolves.toMatchObject({
        ok: false,
        error: { code: 'syntax_error', errors: [{ path: 'a.js', line: 1, column: 4 }] },
      });
    });

    it('keeps the main thread free while it works', async () => {
      let ticks = 0;
      const timer = setInterval(() => ticks++, 1);
      const result = await checker.run(file('a.js', 'a(1);\n'.repeat(80_000)));
      clearInterval(timer);
      expect(result.ok).toBe(true);
      expect(ticks).toBeGreaterThan(5);
    });
  });
});
