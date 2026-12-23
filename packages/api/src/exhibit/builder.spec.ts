import axios from 'axios';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { BuildCaller, ArtifactBuilder } from './builder';
import { createArtifactBuilder } from './builder';

interface Seen {
  path: string;
  authorization?: string;
  query: unknown;
  body: string;
}

const bundle = {
  ok: true,
  toolchain: 'tools-1',
  entry: 'index.html',
  files: [
    { path: 'index.html', content: '<div id="root"></div>' },
    { path: 'index.js', content: 'render()' },
    { path: 'index.css', content: '' },
  ],
};
const unavailable = { ok: false, error: { code: 'build_unavailable' } };

const warn = jest.fn();
const seen: Seen[] = [];
/** What the program writes. A string is sent as it is, and without one there is no file. */
let output: unknown;
/** Takes the place of the answer to a run. */
let onRun: ((res: express.Response) => void) | undefined;
let server: Server;
let baseUrl: string;
let builder: ArtifactBuilder;

const callerWith = (react: object = {}): BuildCaller =>
  ({
    user: { id: 'person-1', role: 'USER' },
    config: { exhibits: { react: { enabled: true, timeoutMs: 5_000, ...react } } },
  }) as BuildCaller;

/** The three routes of the Code API that a build uses, over real HTTP. */
beforeAll(async () => {
  const app = express();
  app.use(express.text({ type: () => true, limit: '5mb' }));
  app.use((req, _res, next) => {
    const { authorization } = req.headers;
    seen.push({ path: req.path, authorization, query: req.query, body: String(req.body) });
    next();
  });
  app.post('/upload/batch', (_req, res) => {
    res.json({
      storage_session_id: 'sources',
      files: [{ status: 'success', fileId: 'in', filename: 'artifact-input.json' }],
    });
  });
  app.post('/exec', (_req, res) => {
    if (onRun) {
      onRun(res);
      return;
    }
    const file = { id: 'out/1', name: 'artifact-output.json', storage_session_id: 'run' };
    res.json({
      code: output === undefined ? 127 : 0,
      session_id: 'run',
      stdout: '',
      stderr: 'secret detail',
      files: output === undefined ? [] : [file],
    });
  });
  app.get('/download/:session/:file', (_req, res) => {
    res.send(typeof output === 'string' ? output : JSON.stringify(output));
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  seen.length = 0;
  output = bundle;
  onRun = undefined;
  warn.mockClear();
  builder = createArtifactBuilder({
    request: axios.create(),
    getBaseUrl: () => baseUrl,
    getAuthHeaders: async ({ id }) => ({ Authorization: `Bearer ${id}` }),
    logger: { warn },
  });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]);
const input = {
  entry: 'App.tsx',
  files: [
    { path: 'App.tsx', content: 'export default () => "it\'s $(whoami)"' },
    { path: 'logo.png', content: PNG },
  ],
};
const build = (caller = callerWith(), signal?: AbortSignal) => builder.build(caller, input, signal);

describe('building an artifact', () => {
  it('sends the sources as a file and runs the program as the person', async () => {
    expect(await build()).toEqual({
      ok: true,
      value: {
        toolchain: 'tools-1',
        files: bundle.files,
      },
    });
    expect(seen.map(({ path }) => path)).toEqual([
      '/upload/batch',
      '/exec',
      '/download/run/out%2F1',
    ]);
    expect(new Set(seen.map(({ authorization }) => authorization))).toEqual(
      new Set(['Bearer person-1']),
    );
    const [upload, run, download] = seen;
    expect(upload.body).toContain(
      JSON.stringify({
        entry: 'App.tsx',
        files: [
          input.files[0],
          { path: 'logo.png', content: PNG.toString('base64'), encoding: 'base64' },
        ],
      }),
    );
    expect(JSON.parse(run.body)).toEqual({
      lang: 'bash',
      code: 'artifact-build artifact-input.json artifact-output.json',
      timeout: 5_000,
      files: [
        {
          id: 'in',
          kind: 'user',
          resource_id: 'person-1',
          storage_session_id: 'sources',
          name: 'artifact-input.json',
        },
      ],
    });
    expect(download.query).toEqual({ kind: 'user', id: 'person-1' });
  });

  it('returns pictures as bytes, and text as text however it came', async () => {
    const base64 = (bytes: Buffer) => ({ content: bytes.toString('base64'), encoding: 'base64' });
    output = {
      ...bundle,
      files: [
        ...bundle.files,
        { path: 'assets/logo.png', ...base64(PNG) },
        { path: 'assets/mark.svg', ...base64(Buffer.from('<svg/>')) },
      ],
    };
    expect(await build()).toMatchObject({
      value: { files: expect.arrayContaining([{ path: 'assets/mark.svg', content: '<svg/>' }]) },
    });
    expect(await build()).toMatchObject({
      value: { files: expect.arrayContaining([{ path: 'assets/logo.png', content: PNG }]) },
    });
  });

  it('passes on why the sources do not build, cut to a size', async () => {
    const error = {
      code: 'unknown_package',
      message: 'No package "axios"',
      path: 'App.tsx',
      line: 2,
      column: 17,
      package: 'axios',
      available: ['d3', 'react'],
    };
    output = { ok: false, toolchain: 't', errors: [error] };
    expect(await build()).toEqual({ ok: false, error: { code: 'build_failed', errors: [error] } });

    const long = { code: 'failed', message: 'x'.repeat(9_000) };
    output = { ok: false, toolchain: 't', errors: Array.from({ length: 90 }, () => long) };
    const cut = await build();
    expect(!cut.ok && cut.error.code === 'build_failed' && cut.error.errors).toEqual(
      Array.from({ length: 20 }, () => ({ code: 'failed', message: 'x'.repeat(500) })),
    );
  });
});

describe('when there is no build to be had', () => {
  it('says so for a Code API without the program, and logs no output of the run', async () => {
    output = undefined;
    expect(await build()).toEqual(unavailable);
    expect(warn).toHaveBeenCalledWith(expect.any(String), { exitCode: 127 });
  });

  it('says so where no Code API is set up', async () => {
    builder = createArtifactBuilder({
      request: axios.create(),
      getBaseUrl: () => {
        throw new Error('Configure it');
      },
      getAuthHeaders: async () => ({}),
      logger: { warn },
    });
    expect(await build()).toEqual(unavailable);
    expect(seen).toEqual([]);
  });

  it.each([429, 500])('says so when a run is refused with %d', async (status) => {
    onRun = (res) => void res.status(status).json({ error: 'secret detail' });
    expect(await build()).toEqual(unavailable);
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      status,
      type: 'Error',
      timedOut: false,
    });
  });

  it('ends at its time limit', async () => {
    onRun = () => undefined;
    expect(await build(callerWith({ timeoutMs: 300 }))).toEqual(unavailable);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ timedOut: true }),
    );
  });

  it('ends with the run that asked for it, and does not answer then', async () => {
    const stop = new AbortController();
    onRun = () => stop.abort(new Error('stopped'));
    await expect(build(callerWith(), stop.signal)).rejects.toThrow('stopped');
    expect(warn).not.toHaveBeenCalled();
  });

  const page = bundle.files[0];
  it.each([
    ['is no JSON', 'nonsense'],
    ['opens another file', { ...bundle, entry: 'other.html' }],
    ['lacks the page', { ...bundle, files: bundle.files.slice(1) }],
    ['leaves its folder', { ...bundle, files: [page, { path: '../up.js', content: '' }] }],
    ['has a path twice', { ...bundle, files: [page, { path: 'Index.html', content: '' }] }],
    [
      'has more files than there can be',
      { ...bundle, files: [page, ...Array.from('abcdefgh', (path) => ({ path, content: '' }))] },
    ],
    ['fails for no reason', { ok: false, errors: [] }],
  ])('takes no bundle that %s', async (_name, value) => {
    output = value;
    expect(await build()).toEqual(unavailable);
  });
});
