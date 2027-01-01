import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Constants, GraphEvents } from '@librechat/agents';
import { codeEnvironmentAdmissionSchema } from 'librechat-data-provider';
import type { ToolCallRequest, ToolExecuteResult } from '@librechat/agents';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { CodeExecutionContext } from './execution';
import type { ToolExecuteOptions } from './handlers';
import { getCodeBridgeWorkerStatus } from '~/code/bridge';
import { WorkspaceToolHttpError } from '~/code/workspace';
import { createToolExecuteHandler } from './handlers';
import { readWorkspacePicture } from '~/code/fetch';
import { resolveKeptPictures } from './pictures';

type Sent = { path: string; body: Record<string, unknown> };
type Block = { image_url: { url: string } };
type Answer = { status?: number; body: Record<string, unknown> };

const sent: Sent[] = [];
let answer: (body: Record<string, unknown>) => Answer | Promise<Answer>;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
      sent.push({ path: req.url ?? '', body });
      const { status = 200, body: reply } = await answer(body);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  sent.length = 0;
});

const picture = (width: number, height: number, noise = false) =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background: '#2563eb',
      ...(noise ? { noise: { type: 'gaussian', mean: 128, sigma: 60 } } : {}),
    },
  });

/** What a worker answers with for a picture. */
function send(bytes: Buffer, mimeType: string, change: Record<string, unknown> = {}) {
  return ({ workspaceId, path }: Record<string, unknown>): Answer => ({
    body: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId,
      path,
      encoding: 'base64',
      content: bytes.toString('base64'),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mimeType,
      ...change,
    },
  });
}

const refuse = (code: string, error = 'refused'): Answer => ({
  status: 422,
  body: { code, error },
});

function read(
  path: string,
  {
    context = {},
    workspace = {},
    readWorkspaceFile = jest.fn().mockRejectedValue(new Error('read as text')),
    filters,
    signal,
    viewedPictures,
  }: {
    context?: Partial<CodeExecutionContext>;
    workspace?: Partial<NonNullable<CodeExecutionContext['codeWorkspace']>>;
    readWorkspaceFile?: ToolExecuteOptions['readWorkspaceFile'];
    filters?: Record<string, unknown>;
    signal?: AbortSignal;
    viewedPictures?: { keep: number };
  } = {},
): Promise<ToolExecuteResult> {
  const codeExecutionContext: CodeExecutionContext = {
    baseUrl,
    codeSessionKey: 'execute_code:stateful:attached',
    executionProfile: 'stateful',
    environmentType: 'attached',
    environmentId: 'my-computer',
    bridgeWorkerId: 'worker-1',
    statefulSessions: true,
    codeWorkspace: {
      environmentId: 'my-computer',
      workspaceId: 'project',
      operations: ['read_file'],
      readFileFeatures: ['image'],
      ...workspace,
    },
    ...context,
  };
  const handler = createToolExecuteHandler({
    loadTools: async () => ({
      loadedTools: [],
      configurable: {
        req: {
          user: { id: 'user-1' },
          config: { filters, endpoints: { agents: { viewedPictures } } },
        },
        codeEnvAvailable: true,
        accessibleSkillIds: [],
        codeExecutionContext,
      },
    }),
    readWorkspacePicture,
    readWorkspaceFile,
  });
  const toolCalls: ToolCallRequest[] = [
    { id: 'call-1', name: Constants.READ_FILE, args: { path } },
  ];
  return new Promise((resolve, reject) => {
    handler.handle(GraphEvents.ON_TOOL_EXECUTE, {
      toolCalls,
      signal,
      resolve: ([result]: ToolExecuteResult[]) => resolve(result),
      reject,
    });
  });
}

/** The picture the model gets. */
async function shown(result: ToolExecuteResult) {
  const { content } = result.artifact as { content: Block[] };
  return open(content);
}

/** The small copy that stays with the model later. */
async function small(result: ToolExecuteResult) {
  const { keep } = result.artifact as { keep: { preview: Block[] } };
  return open(keep.preview);
}

async function open([{ image_url }]: Block[]) {
  const [head, data] = image_url.url.split(',');
  const bytes = Buffer.from(data, 'base64');
  return { head, bytes, ...(await sharp(bytes).metadata()) };
}

const text = (content: string) =>
  jest.fn(async () => ({
    protocolVersion: 1 as const,
    operation: 'read_file' as const,
    workspaceId: 'project',
    path: 'x',
    content,
    startLine: 1,
    endLine: 1,
    truncated: false,
  }));

const tooLarge = () =>
  jest
    .fn()
    .mockRejectedValue(
      new WorkspaceToolHttpError(
        'rejected',
        422,
        JSON.stringify({ code: 'READ_LIMIT_EXCEEDED', error: 'too large' }),
      ),
    );

describe('pictures from a connected computer', () => {
  it('reach the model as they are when every provider takes them', async () => {
    const png = await picture(300, 200).png().toBuffer();
    answer = send(png, 'image/png');
    const result = await read('workspace/shots/after.png');

    expect(result).toMatchObject({
      status: 'success',
      content: expect.stringMatching(
        `^Image: workspace/shots/after.png \\(${png.length} bytes, image/png, 300x200\\)\n`,
      ),
    });
    expect((await shown(result)).bytes.equals(png)).toBe(true);
    expect(sent).toEqual([
      {
        path: '/workspace-tools/execute',
        body: {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: 'project',
          path: 'shots/after.png',
          encoding: 'base64',
          maxBytes: 10 * 1024 * 1024,
        },
      },
    ]);
  });

  it('are scaled down, turned upright and named with both sizes', async () => {
    const photo = await picture(1000, 4000).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    answer = send(photo, 'image/jpeg');
    const result = await read('workspace/photo.jpg');

    expect(result.content).toContain('image/jpeg, 4000x1000). Shown: scaled to 2000x500.');
    expect(await shown(result)).toMatchObject({ width: 2000, height: 500, format: 'jpeg' });
  });

  it('over 4 MiB pass, and the copy stays under 1 MiB', async () => {
    const png = await picture(1900, 1200, true).png().toBuffer();
    expect(png.length).toBeGreaterThan(4 * 1024 * 1024);
    answer = send(png, 'image/png');
    const copy = await shown(await read('workspace/noise.png'));

    expect(copy.format).toBe('jpeg');
    expect(copy.bytes.length).toBeLessThanOrEqual(1024 * 1024);
  });

  it('that move are shown by their first picture', async () => {
    const frames = await Promise.all(
      ['#ff0000', '#00ff00', '#0000ff'].map((background) =>
        sharp({ create: { width: 40, height: 30, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const gif = await sharp(frames, { join: { animated: true } })
      .gif()
      .toBuffer();
    answer = send(gif, 'image/gif');
    const result = await read('workspace/loading.gif');

    expect(result.content).toContain('first of 3 pictures of an animation');
    const copy = await shown(result);
    expect(copy).toMatchObject({ head: 'data:image/png;base64', width: 40, height: 30 });
    const { dominant } = await sharp(copy.bytes).stats();
    expect(dominant.r).toBeGreaterThan(200);
  });

  it.each(['png', 'jpeg'] as const)('carry a small copy without metadata (%s)', async (format) => {
    const file = await picture(900, 600)
      .withExif({ IFD0: { Copyright: 'somebody' } })
      .toFormat(format)
      .toBuffer();
    answer = send(file, `image/${format}`);
    const result = await read(`workspace/a.${format}`);
    const copy = await small(result);

    expect(copy).toMatchObject({
      head: `data:image/${format};base64`,
      format,
      width: 200,
      height: 133,
    });
    expect(copy.exif).toBeUndefined();
    expect(copy.bytes.includes('somebody')).toBe(false);
  });

  it('do not grow in their small copy', async () => {
    answer = send(await picture(30, 20).png().toBuffer(), 'image/png');
    expect(await small(await read('workspace/a.png'))).toMatchObject({ width: 30, height: 20 });
  });

  it('are shown once, without a small copy, where none are to be kept', async () => {
    const png = await picture(300, 200).png().toBuffer();
    answer = send(png, 'image/png');
    const result = await read('workspace/a.png', { viewedPictures: { keep: 0 } });

    expect(result.content).toBe(`Image: workspace/a.png (${png.length} bytes, image/png, 300x200)`);
    expect(result.artifact).not.toHaveProperty('keep');
  });

  it('follow the limits of the environment', async () => {
    answer = send(await picture(900, 600).png().toBuffer(), 'image/png');
    const result = await read('workspace/a.png', {
      context: {
        codeEnvironmentConfigSchema: {
          limits: { maxReadImageBytes: 500_000, maxReadImageDimension: 300 },
        },
      },
    });

    expect(sent[0].body.maxBytes).toBe(500_000);
    expect(await shown(result)).toMatchObject({ width: 300, height: 200 });
  });

  it('are asked for once even where other requests are kept for a day', async () => {
    answer = send(await picture(3, 2).png().toBuffer(), 'image/png');
    const result = await read('workspace/a.png', {
      context: {
        codeEnvironmentConfigSchema: {
          admission: codeEnvironmentAdmissionSchema.parse({ durableRequests: true }),
        },
      },
    });

    expect(result.status).toBe('success');
    expect(sent.map(({ path }) => path)).toEqual(['/workspace-tools/execute']);
  });

  it('come from the separate worktree and the workspace copy they are in', async () => {
    answer = send(await picture(3, 2).png().toBuffer(), 'image/png');
    await read('workspace/.worktrees/fix/a.png', { workspace: { linkedWorktrees: true } });
    await read('workspace/a.png', { workspace: { workspaceInstanceId: 'b'.repeat(64) } });

    expect(sent[0].body).toMatchObject({ worktree: 'fix', path: 'a.png' });
    expect(sent[1].body).toMatchObject({ workspaceInstanceId: 'b'.repeat(64) });
  });
});

describe('resolveKeptPictures', () => {
  it.each([
    [undefined, { images: 4, dropAtOnce: 2 }],
    [{ keep: 1 }, { images: 1, dropAtOnce: 1 }],
    [{ keep: 10 }, { images: 10, dropAtOnce: 2 }],
  ])('answers %j', (viewedPictures, limits) => {
    expect(resolveKeptPictures({ viewedPictures })).toMatchObject(limits);
  });

  it('keeps none with 0', () => {
    expect(resolveKeptPictures({ viewedPictures: { keep: 0 } })).toBeUndefined();
  });
});

describe('when a picture cannot be shown', () => {
  it.each<[string, ToolExecuteOptions['readWorkspaceFile']]>([
    ['a PNG as text', text('\uFFFDPNG\r\n\u001a\n\0\0\0\rIHDR')],
    ['a picture as text without a zero byte', text('\uFFFD\uFFFD\uFFFD')],
    ['that the file is too large', tooLarge()],
  ])('an older program is named when it answers with %s', async (_label, readWorkspaceFile) => {
    const workspace = { readFileFeatures: undefined };
    const result = await read('workspace/a.png', { workspace, readWorkspaceFile });

    expect(result.status).toBe('error');
    expect(result.errorMessage).toContain('cannot send pictures yet');
    expect(sent).toEqual([]);
  });

  it('a workspace without read access refuses', async () => {
    const result = await read('workspace/a.png', { workspace: { operations: ['list_files'] } });

    expect(result.errorMessage).toContain('read_file');
    expect(sent).toEqual([]);
  });

  it.each([
    [
      'its name',
      { fields: ['name'], customPatterns: [{ id: 'x', label: 'x', regex: 'SECRET' }] },
      'content_filter_block',
    ],
    ['its content', { fields: ['content'], uninspectable: 'block' }, 'could not be inspected'],
  ])('a rule about %s refuses before anything is fetched', async (_label, pii, message) => {
    const result = await read('workspace/SECRET.png', {
      filters: { files: { pii: { starterPatterns: [], ...pii } } },
    });

    expect(result.errorMessage).toContain(message);
    expect(result.artifact).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('too large a file gets the limit and a way out', async () => {
    answer = () => refuse('READ_LIMIT_EXCEEDED');
    const result = await read('workspace/a.png');

    expect(result.errorMessage).toContain(`over the ${10 * 1024 * 1024}-byte limit`);
    expect(result.errorMessage).toContain('smaller copy');
  });

  it.each(['EXECUTION_ABORTED', 'ASSIGNMENT_EXPIRED'])(
    'a connection too slow for the picture is named (%s)',
    async (code) => {
      answer = () => refuse(code);
      const result = await read('workspace/a.png');

      expect(result.errorMessage).toContain('in time');
      expect(result.errorMessage).toContain('smaller copy');
    },
  );

  it.each([
    ['small', 400, 300],
    ['large', 900, 700],
  ])('a half-written %s file is called incomplete', async (_label, width, height) => {
    const png = await picture(width, height, true).png().toBuffer();
    answer = send(png.subarray(0, png.length / 2), 'image/png');
    const result = await read('workspace/a.png');

    expect(result.status).toBe('error');
    expect(result.errorMessage).toContain('incomplete, damaged');
  });

  it.each([
    ['another size', { bytes: 7 }],
    ['another hash', { sha256: 'a'.repeat(64) }],
    ['another type', { mimeType: 'image/jpeg' }],
    ['another path', { path: 'other.png' }],
    ['no type', { mimeType: undefined }],
    ['a field nobody knows', { extra: true }],
  ])('an answer with %s than its bytes is refused', async (_label, change) => {
    answer = send(await picture(3, 2).png().toBuffer(), 'image/png', change);
    const result = await read('workspace/a.png');

    expect(result.errorMessage).toContain('Workspace tool request invalid');
    expect(result.artifact).toBeUndefined();
  });

  it('a missing file is explained like any other', async () => {
    answer = () => refuse('NOT_FOUND', 'Workspace path does not exist');
    const result = await read('workspace/a.png');

    expect(result.status).toBe('error');
    expect(result.errorMessage).toContain('does not exist');
  });

  it('stops when the person stops', async () => {
    const stop = new AbortController();
    answer = () => new Promise(() => stop.abort());
    const outcome = await read('workspace/a.png', { signal: stop.signal }).then(
      ({ status }) => status,
      () => 'stopped',
    );

    expect(sent).toHaveLength(1);
    expect(outcome).not.toBe('success');
  });
});

describe('the content decides, not the name', () => {
  it.each([
    ['a worker that knows pictures', undefined, 1],
    ['an older worker', { readFileFeatures: undefined }, 0],
  ])('text with the name of a picture is read as text with %s', async (_l, workspace, requests) => {
    answer = () => refuse('NOT_AN_IMAGE');
    const readWorkspaceFile = text('version https://git-lfs.github.com/spec/v1');
    const result = await read('workspace/logo.png', { workspace, readWorkspaceFile });

    expect(result).toMatchObject({ status: 'success' });
    expect(result.content).toContain('git-lfs');
    expect(sent).toHaveLength(requests);
  });

  it('a picture with another name is shown', async () => {
    answer = send(await picture(3, 2).png().toBuffer(), 'image/png');
    const readWorkspaceFile = text('\uFFFDPNG\r\n\u001a\n\0\0\0\rIHDR');
    const result = await read('workspace/screenshot', { readWorkspaceFile });

    expect(result.content).toContain('Image: workspace/screenshot (');
    expect(await shown(result)).toMatchObject({ width: 3, height: 2 });
  });

  it('a picture with another name is shown when it is too large to be read as text', async () => {
    answer = send(await picture(3, 2).png().toBuffer(), 'image/png');
    const result = await read('workspace/screenshot.bin', { readWorkspaceFile: tooLarge() });

    expect(result.content).toContain('Image: workspace/screenshot.bin (');
  });

  it('another file that is too large for text keeps its own error', async () => {
    answer = () => refuse('NOT_AN_IMAGE');
    const result = await read('workspace/data.bin', { readWorkspaceFile: tooLarge() });

    expect(result.status).toBe('error');
    expect(result.errorMessage).toContain('READ_LIMIT_EXCEEDED');
  });

  it.each([
    ['a worker that knows pictures', undefined, 1],
    ['an older worker', { readFileFeatures: undefined }, 0],
  ])('another binary file stays an error with %s', async (_label, workspace, requests) => {
    answer = () => refuse('NOT_AN_IMAGE');
    const result = await read('workspace/data.bin', {
      workspace,
      readWorkspaceFile: text('a\0b'),
    });

    expect(result.errorMessage).toContain('binary file');
    expect(sent).toHaveLength(requests);
  });
});

it('reads from a worker status whether pictures can be sent', async () => {
  const status = (readFileFeatures: unknown) =>
    getCodeBridgeWorkerStatus({
      baseURL: baseUrl,
      token: 'token',
      workerId: 'worker-1',
      fetchImpl: async () =>
        Response.json({
          protocolVersion: 1,
          workerId: 'worker-1',
          online: true,
          ready: true,
          leaseExpiresInMs: 1000,
          capabilities: {
            statefulWorkspace: true,
            sandboxProfile: 'srt',
            runtimes: ['bash'],
            workspaceTools: {
              protocolVersion: 1,
              operations: ['read_file'],
              workspaces: [{ id: 'project' }],
              readFileFeatures,
            },
          },
        }),
    });

  expect((await status(['image', 'video'])).readFileFeatures).toEqual(['image']);
  expect(await status(undefined)).not.toHaveProperty('readFileFeatures');
  expect(await status('image')).not.toHaveProperty('readFileFeatures');
});
