import axios from 'axios';
import express from 'express';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { ImportBudget, WorkspaceAccess } from './types';
import type { ArtifactCaller } from '../service';
import { createWorkspaceReader } from './workspace';

jest.setTimeout(60_000);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);
const caller = { user: { id: 'person-1', role: 'USER' }, config: {} } as ArtifactCaller;
const hasPython = spawnSync('python3', ['-c', 'import os; os.mkdir']).status === 0;

let server: Server;
let baseUrl: string;
/** Stands for the folder that a sandbox works in. */
let root: string;
let runs: { code: string; [key: string]: unknown }[];
let downloads: unknown[];
/** Takes the place of the program. */
let onRun: ((res: express.Response) => void) | undefined;
/** Changes what a download gives. */
let onDownload: ((bytes: Buffer) => Buffer) | undefined;
const warn = jest.fn();
const read = createWorkspaceReader({
  request: axios.create(),
  logger: { warn },
  getAuthHeaders: async ({ id }) => ({ Authorization: `Bearer ${id}` }),
});

/** Runs the real program against a folder of this computer, and answers as the Code API does. */
beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.post('/exec', async (req, res) => {
    runs.push(req.body);
    if (onRun) {
      onRun(res);
      return;
    }
    const { code } = req.body;
    if (code.startsWith('rm ')) {
      res.json({ stdout: '', files: [] });
      return;
    }
    const encoded = /b64decode\("([^"]+)"\)/.exec(code)?.[1] ?? '';
    const input = { ...JSON.parse(Buffer.from(encoded, 'base64').toString()), root };
    const script = code
      .replace(encoded, Buffer.from(JSON.stringify(input)).toString('base64'))
      .replace(/^python3 - <<'PY'\n/, '')
      .replace(/\nPY$/, '');
    const { stdout } = spawnSync('python3', ['-'], { input: script, encoding: 'utf8' });
    const made = await readdir(join(root, input.folder)).catch(() => []);
    res.json({
      stdout: `a profile says hello\n${stdout}`,
      session_id: 'run',
      files: made.map((name) => ({
        id: encodeURIComponent(`${input.folder}/${name}`),
        name: `${input.folder}/${name}`,
        storage_session_id: 'run',
      })),
    });
  });
  app.get('/download/:session/:file', async (req, res) => {
    downloads.push(req.query);
    const bytes = await readFile(join(root, decodeURIComponent(req.params.file)));
    res.send(onDownload ? onDownload(bytes) : bytes);
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(async () => {
  runs = [];
  downloads = [];
  onRun = undefined;
  onDownload = undefined;
  warn.mockClear();
  root = await mkdtemp(join(tmpdir(), 'workspace-'));
});

afterEach(() => rm(root, { recursive: true, force: true }));

const newBudget = (fields: Partial<ImportBudget> = {}): ImportBudget => ({
  fileSize: 20_000_000,
  versionSize: 40_000_000,
  left: 40_000_000,
  ...fields,
});

const copy = (
  names: (string | { name: string; as: string })[],
  budget = newBudget(),
  access: Partial<WorkspaceAccess> = {},
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
) =>
  read(
    caller,
    { baseUrl, executionProfile: 'default', ...access },
    names.map((name) => (typeof name === 'string' ? { name } : name)),
    budget,
    { timeoutMs: 20_000, ...options },
  );

const describeWithPython = hasPython ? describe : describe.skip;

describeWithPython('copying files out of a sandbox', () => {
  it('gives text as text and bytes as bytes, by relative and by full path', async () => {
    await mkdir(join(root, 'out'));
    await writeFile(join(root, 'out', 'chart.png'), PNG);
    await writeFile(join(root, 'data.csv'), 'a,b\n1,2\n');
    await writeFile(join(root, 'empty.txt'), '');
    const budget = newBudget();

    const result = await copy(
      [join(root, 'out', 'chart.png'), { name: 'data.csv', as: 'data/table.csv' }, 'empty.txt'],
      budget,
    );
    expect(result).toEqual({
      ok: true,
      files: [
        { path: 'chart.png', content: PNG },
        { path: 'data/table.csv', content: 'a,b\n1,2\n' },
        { path: 'empty.txt', content: '' },
      ],
    });
    expect(budget.left).toBe(40_000_000 - PNG.length - 8);
    expect(downloads).toEqual([{ kind: 'user', id: 'person-1' }]);
  });

  it('takes files that are larger than one download in several', async () => {
    const large = Buffer.alloc(17_000_000, 7);
    await writeFile(join(root, 'large.wasm'), large);
    const result = await copy(['large.wasm']);
    expect(result.ok && Buffer.compare(Buffer.from(result.files[0].content), large)).toBe(0);
    expect(downloads).toHaveLength(3);
  });

  it('names every file that is wrong and then writes nothing', async () => {
    await mkdir(join(root, 'folder'));
    await writeFile(join(root, 'fine.txt'), 'fine');
    await writeFile(join(root, 'big.txt'), 'x'.repeat(50));
    const outside = relative(root, join(tmpdir(), 'anything'));

    expect(
      await copy(
        ['fine.txt', 'gone.txt', 'folder', outside, 'big.txt'],
        newBudget({ fileSize: 10 }),
      ),
    ).toEqual({
      ok: false,
      faults: [
        { from: 'workspace', file: 'gone.txt', code: 'file_not_found' },
        { from: 'workspace', file: 'folder', code: 'not_a_file' },
        { from: 'workspace', file: outside, code: 'outside_workspace' },
        { from: 'workspace', file: 'big.txt', code: 'file_too_large', size: 50, limit: 10 },
      ],
    });
    expect((await readdir(root)).sort()).toEqual(['big.txt', 'fine.txt', 'folder']);
    expect(downloads).toEqual([]);
  });

  it('counts the limit for all files together', async () => {
    await writeFile(join(root, 'a.txt'), '12345');
    await writeFile(join(root, 'b.txt'), '12345');
    const budget = newBudget({ versionSize: 8, left: 8 });
    expect(await copy(['a.txt', 'b.txt'], budget)).toMatchObject({
      ok: false,
      faults: [{ file: 'b.txt', code: 'version_too_large', limit: 8 }],
    });
  });

  it('follows a link only to a file of the same folder', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'elsewhere-'));
    try {
      await writeFile(join(elsewhere, 'secret.txt'), 'secret');
      await writeFile(join(root, 'real.txt'), 'real');
      await symlink(join(elsewhere, 'secret.txt'), join(root, 'out.txt'));
      await symlink(join(root, 'real.txt'), join(root, 'in.txt'));
      expect(await copy(['in.txt'])).toMatchObject({ ok: true, files: [{ content: 'real' }] });
      expect(await copy(['out.txt'])).toMatchObject({
        ok: false,
        faults: [{ code: 'outside_workspace' }],
      });
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('keeps names out of the program', async () => {
    const name = '$(touch made).txt"; import os #';
    await copy([name]);
    expect(runs[0].code).not.toContain('touch');
    expect(await readdir(root)).toEqual([]);
  });

  it("runs in the session of the agent's other tools and removes its copy there", async () => {
    await writeFile(join(root, 'a.txt'), 'a');
    const files = [{ id: 'f', name: 'a.txt', storage_session_id: 's' }];
    const access = { sessionId: 'session', files, runtimeSessionHint: 'hint' };
    const lasting = { ...access, executionProfile: 'stateful' } as const;
    expect(await copy(['a.txt'], newBudget(), lasting)).toMatchObject({ ok: true });
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).toMatchObject({ session_id: 'session', files, runtime_session_hint: 'hint' });
    }
    expect(runs[1].code).toMatch(/^rm -rf -- \/mnt\/data\/artifact-files-[0-9a-f]{16}$/);
  });

  it('copies nothing when a part of the bytes is missing', async () => {
    await writeFile(join(root, 'a.txt'), '12345');
    onDownload = (bytes) => bytes.subarray(1);
    expect(await copy(['a.txt'])).toEqual({ ok: false });
  });
});

it('names a file that was too large for the sandbox, and not one that is only missing', async () => {
  const names = ['/mnt/data/out/big.bin', './out/../out/big.bin', 'made.bin', 'big.bin'];
  const files = names.map(() => ({ code: 'file_not_found' }));
  onRun = (res) => res.json({ stdout: JSON.stringify({ parts: 0, files }) });
  const oversized = [{ path: 'out/big.bin', size: 30_000_000 }, { path: '/mnt/data/made.bin' }];
  expect(await copy(names, newBudget(), { oversized })).toEqual({
    ok: false,
    faults: [
      { from: 'workspace', file: names[0], code: 'file_too_large', size: 30_000_000 },
      { from: 'workspace', file: names[1], code: 'file_too_large', size: 30_000_000 },
      { from: 'workspace', file: 'made.bin', code: 'file_too_large' },
      { from: 'workspace', file: 'big.bin', code: 'file_not_found' },
    ],
  });
});

describe('a sandbox that does not answer as it should', () => {
  it.each([
    ['fails', (res: express.Response) => res.status(500).json({ message: 'secret detail' })],
    ['prints something else', (res: express.Response) => res.json({ stdout: 'secret detail' })],
    [
      'answers for fewer files',
      (res: express.Response) => res.json({ stdout: '{"parts":0,"files":[]}' }),
    ],
    [
      'keeps a part back',
      (res: express.Response) => res.json({ stdout: '{"parts":1,"files":[{"size":3}]}' }),
    ],
  ])('gives no files when it %s', async (_case, answer) => {
    onRun = answer;
    expect(await copy(['a.txt'])).toEqual({ ok: false });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret detail');
  });

  it('is given up after the time that a deployment allows', async () => {
    onRun = () => undefined;
    expect(await copy(['a.txt'], newBudget(), {}, { timeoutMs: 100 })).toEqual({ ok: false });
  });

  it('ends with the run of the agent', async () => {
    const stop = new AbortController();
    onRun = () => stop.abort(new Error('stopped'));
    await expect(copy(['a.txt'], newBudget(), {}, { signal: stop.signal })).rejects.toThrow(
      'stopped',
    );
  });
});
