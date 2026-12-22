import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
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
  const logger = { warn: jest.fn() };
  const failures = () =>
    logger.warn.mock.calls.map(([, { reason, attempt }]) => ({ reason, attempt }));
  beforeEach(() => logger.warn.mockReset());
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

  it('serves more calls than may run at once, in turn', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 2 });
    const calls = Array.from({ length: 10 }, () => run(file('go')));
    await expect(Promise.all(calls)).resolves.toEqual(calls.map(() => passed));
  });

  it('answers busy only when no place got free in time', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 1, logger });
    const controller = new AbortController();
    const first = run(file('wait'), { signal: controller.signal });
    const loadSources = jest.fn().mockResolvedValue({ sources: new Map() });
    await expect(run(file('go'), { startMs: 200, loadSources })).resolves.toEqual(refused('busy'));
    expect(loadSources).not.toHaveBeenCalled();
    expect(failures()).toEqual([{ reason: 'no_place', attempt: 1 }]);
    const next = run(file('go'), { loadSources });
    controller.abort();
    await expect(first).rejects.toThrow('cancelled');
    await expect(next).resolves.toEqual(passed);
    expect(loadSources).toHaveBeenCalledTimes(1);
  });

  it('releases a slot immediately when source loading is cancelled', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 1 });
    const controller = new AbortController();
    let started: (signal: AbortSignal) => void = () => undefined;
    const loading = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    const first = run(file('go'), {
      signal: controller.signal,
      loadSources: (signal) => {
        started(signal);
        return new Promise(() => undefined);
      },
    });
    const loadSignal = await loading;
    controller.abort();

    await expect(first).rejects.toThrow('cancelled');
    expect(loadSignal.aborted).toBe(true);
    await expect(run(file('go'))).resolves.toEqual(passed);
  });

  it('leaves the line when the run is cancelled', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 1 });
    const first = new AbortController();
    const second = new AbortController();
    const running = run(file('wait'), { signal: first.signal });
    const waiting = run(file('go'), { signal: second.signal });
    const last = run(file('go'));
    second.abort();
    await expect(waiting).rejects.toThrow('cancelled');
    first.abort();
    await expect(running).rejects.toThrow('cancelled');
    await expect(last).resolves.toEqual(passed);
  });

  it('takes an answer that came while this process was held up', async () => {
    checker = createDraftChecker(fixture, { timeoutMs: 500, logger });
    await run(file('go'));
    const answer = run(file('go'));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    await expect(answer).resolves.toEqual(passed);
    expect(failures()).toEqual([]);
  });

  describe('when a check goes wrong once', () => {
    let directory: string;
    beforeEach(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'exhibit-'));
    });
    afterEach(() => rm(directory, { recursive: true }));

    it.each([
      ['loop', 'time'],
      ['memory', 'memory'],
      ['crash', 'crash'],
    ])('tries again in a new process: %s', async (kind, reason) => {
      const timeoutMs = kind === 'loop' ? 2000 : 60_000;
      checker = createDraftChecker(fixture, { timeoutMs, heapMb: 32, logger });
      await run(file('go'));
      const once = file(`${kind}-once`, path.join(directory, 'marker'));
      await expect(run(once)).resolves.toEqual(passed);
      expect(failures()).toEqual([{ reason, attempt: 1 }]);
    });
  });

  it.each([
    ['the last attempt', 'loop', 2],
    ['a start that took too long', 'slow', 1],
  ])('stays cancelled when the run is stopped while it ends %s', async (_, kind, attempts) => {
    const controller = new AbortController();
    const slow = path.join(__dirname, '__fixtures__/slow-worker.cjs');
    checker = createDraftChecker(kind === 'slow' ? slow : fixture, { timeoutMs: 300, logger });
    logger.warn.mockImplementation((_message, { attempt }) => {
      if (attempt === attempts) {
        controller.abort();
      }
    });
    const startMs = kind === 'slow' ? 200 : undefined;
    const stopped = run(file('loop'), { startMs, signal: controller.signal });
    await expect(stopped).rejects.toThrow('cancelled');
    expect(failures()).toHaveLength(attempts);
  });

  it('logs what was too much, and nothing of the content', async () => {
    checker = createDraftChecker(fixture, { timeoutMs: 500, logger });
    await expect(run(file('loop', 'PRIVATE-CONTENT'))).resolves.toEqual(refused('check_failed'));
    expect(failures()).toEqual([
      { reason: 'time', attempt: 1 },
      { reason: 'time', attempt: 2 },
    ]);
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ files: 1, edits: 0, bytes: 15, isFresh: true }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('PRIVATE');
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

  it('gives no verdict when the worker cannot be started', async () => {
    checker = createDraftChecker(path.join(__dirname, 'missing.cjs'), patient);
    await expect(run(file('go'))).resolves.toEqual(refused('check_failed'));
  });

  it('gives no verdict when the process crashes, and does not log its message', async () => {
    checker = createDraftChecker(fixture, { ...patient, logger });
    await expect(run(file('crash'))).resolves.toEqual(refused('check_failed'));
    expect(failures().map(({ reason }) => reason)).toEqual(['crash', 'crash']);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('PRIVATE');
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

  it('closes idle and active workers, awaits exits across concurrent close calls, and unblocks pending loads', async () => {
    checker = createDraftChecker(fixture, { ...patient, maxConcurrent: 2, logger });
    // Idle worker spawned lazily on first check, then closed before its 30s idle timeout.
    await expect(run(file('go'))).resolves.toEqual(passed);

    // Active worker currently waiting on a check.
    const activeRun = run(file('wait'));
    // Second call blocked in loadSources that ignores its abort signal.
    let loadStarted!: () => void;
    const onLoadStarted = new Promise<void>((resolve) => {
      loadStarted = resolve;
    });
    const loadingRun = run(file('go'), {
      loadSources: () => {
        loadStarted();
        return new Promise(() => undefined);
      },
    });
    await onLoadStarted;

    // Concurrent and repeated close calls all settle cleanly after workers exit.
    await Promise.all([checker.close(), checker.close()]);
    await checker.close();

    await expect(activeRun).resolves.toEqual(refused('busy'));
    await expect(loadingRun).resolves.toEqual(refused('busy'));
    expect(failures()).toEqual([]);
    await expect(run(file('go'))).resolves.toEqual(refused('busy'));
  });

  it('preserves caller cancellation precedence over shutdown and refuses new work when shutting down', async () => {
    let shuttingDown = false;
    checker = createDraftChecker(fixture, {
      ...patient,
      isShuttingDown: () => shuttingDown,
    });
    const controller = new AbortController();
    controller.abort();
    shuttingDown = true;

    await expect(run(file('go'), { signal: controller.signal })).rejects.toThrow('aborted');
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
