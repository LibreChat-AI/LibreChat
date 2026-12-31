import sharp from 'sharp';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { ImageEditErrorCode } from 'librechat-data-provider';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PictureJob } from './worker';
import {
  readImageSize,
  verifyImageBuffer,
  resizeImageBuffer,
  prepareGeneratedImage,
  createImageToolArtifact,
} from '../resize';
import { resolveUploadErrorMessage, resolveUploadErrorStatus } from '~/utils/files';
import { checkDocumentService, setDocumentService } from '../documents/service';
import { changePicture, inspectPicture, verifyPicture } from './index';
import { pictureFailure } from '../upload/errors';
import { prepareAreaInputs } from '../area/tool';
import { prepareImageUpload } from '../format';
import { resizeAvatar } from '../avatar';
import * as steps from './steps';

/* Whatever this process decodes itself is counted. The service below has the real steps. */
jest.mock('./steps', () => {
  const actual = jest.requireActual('./steps');
  return {
    ...actual,
    changePicture: jest.fn(actual.changePicture),
    verifyPicture: jest.fn(actual.verifyPicture),
    inspectPicture: jest.fn(actual.inspectPicture),
  };
});
const real = jest.requireActual<typeof import('./steps')>('./steps');
const local = [steps.changePicture, steps.verifyPicture, steps.inspectPicture];

const TOKEN = 'a'.repeat(64);
const LIMIT = 200_000;
const UNAVAILABLE = 'com_error_files_pictures_unavailable';
type Reply = (req: IncomingMessage, res: ServerResponse, body: Buffer) => unknown;

let dir: string;
let tokenFile: string;
let server: Server;
let url: string;
let port: number;
let asked: string[] = [];
let offersPictures = true;
let reply: Reply;

/** Answers as the service does, by its readme. */
const work: Reply = async (req, res, body) => {
  const { overlayBytes, ...job }: PictureJob & { overlayBytes: number } = JSON.parse(
    String(req.headers['x-extraction-picture']),
  );
  const input = body.subarray(0, body.length - overlayBytes);
  const overlay = overlayBytes ? body.subarray(body.length - overlayBytes) : undefined;
  const run = {
    inspect: async () => ({ buffer: input, facts: await real.inspectPicture(input) }),
    verify: () => real.verifyPicture(input, job.operation === 'verify' ? job : {}),
    change: () => real.changePicture(input, job.operation === 'change' ? job.passes : [], overlay),
  }[job.operation];
  const picture = await run().catch(() => null);
  if (!picture) {
    return refuse(422, 'INVALID_PICTURE')(req, res, body);
  }
  const changed = picture.buffer !== input;
  tell(res, body, { facts: picture.facts, changed });
  res.end(changed ? picture.buffer : undefined);
};
const tell = (res: ServerResponse, body: Buffer, content: object) =>
  res.setHeader(
    'X-Extraction-Result',
    JSON.stringify({
      version: 1,
      operation: 'picture.process',
      inputSha256: createHash('sha256').update(body).digest('hex'),
      ...content,
    }),
  );
const refuse =
  (status: number, code: string): Reply =>
  (_req, res) =>
    res.writeHead(status).end(JSON.stringify({ error: { code } }));
const cut: Reply = (req) => req.socket.destroy();

const listen = (at = 0) =>
  new Promise<void>((resolve) => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        asked.push(req.url ?? '');
        if (req.url === '/v1/capabilities') {
          const operations: Record<string, object> = {
            'document.extract-text': { path: '/v1/extract-text' },
            'document.preview': { path: '/v1/preview' },
            'document.pdf-page-count': { path: '/v1/pdf-page-count' },
            ...(offersPictures && {
              'picture.process': { path: '/v1/picture', inputBytes: LIMIT },
            }),
          };
          const limits = { concurrency: 2, deadlineMs: 60_000 };
          res.end(JSON.stringify({ version: 1, operations, limits, isolation: { landlock: 6 } }));
          return;
        }
        void reply(req, res, Buffer.concat(chunks));
      });
    }).listen(at, '127.0.0.1', resolve);
  });
const close = () => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
};
/** Lets time pass quickly, so that an outage of 15 seconds takes a few attempts. */
const hurry = () => {
  const start = Date.now();
  let calls = 0;
  return jest.spyOn(Date, 'now').mockImplementation(() => start + 2_000 * calls++);
};
const pictures = () => asked.filter((path) => path === '/v1/picture').length;
const photo = (width = 400, height = 300) =>
  sharp({ create: { width, height, channels: 3, background: '#c33' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();

let warn: jest.SpyInstance;
let clock = Date.now();

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'pictures-'));
  tokenFile = path.join(dir, 'token');
  await writeFile(tokenFile, TOKEN);
  await listen();
  port = (server.address() as AddressInfo).port;
  url = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  asked = [];
  offersPictures = true;
  reply = work;
  jest.clearAllMocks();
  setDocumentService({ url, tokenFile });
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
  /* An outage of the test before is long over. */
  clock += 3_600_000;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
});
const expectNothingLocal = () => {
  for (const step of local) {
    expect(step).not.toHaveBeenCalled();
  }
};

describe('pictures processed by the extraction service', () => {
  it('gives the same picture as the server would', async () => {
    const input = await photo();
    const upload = { buffer: input, fileName: 'photo.jpg', outputType: 'webp' };
    const remote = await prepareImageUpload(upload);
    expectNothingLocal();
    expect(asked).toEqual(['/v1/capabilities', '/v1/picture']);

    setDocumentService({ url, tokenFile, pictures: false });
    asked = [];
    expect(await prepareImageUpload(upload)).toEqual(remote);
    expect(asked).toEqual([]);
    expect(remote).toMatchObject({ width: 300, height: 400, fileName: 'photo.webp' });
  });

  it('sends an overlay behind the picture', async () => {
    const input = await sharp(await photo())
      .png()
      .toBuffer();
    const overlay = await sharp({
      create: { width: 9, height: 9, channels: 3, background: '#0f0' },
    })
      .png()
      .toBuffer();
    const passes = [{ overlay: { left: 0, top: 0 } }];
    const { buffer } = await changePicture(input, passes, { overlay });
    expectNothingLocal();
    expect(buffer).toEqual((await real.changePicture(input, passes, overlay)).buffer);
  });

  it('returns the bytes it was given when nothing changed', async () => {
    const input = await photo();
    expect((await verifyPicture(input))?.buffer).toBe(input);
    expect(await inspectPicture(input)).toEqual(await real.inspectPicture(input));
    expect(asked.filter((path) => path === '/v1/capabilities')).toHaveLength(1);
    expectNothingLocal();
  });
});

describe('a picture that the service refuses', () => {
  it.each(['INVALID_PICTURE', 'RESOURCE_LIMIT', 'OUTPUT_LIMIT', 'DEADLINE'])(
    'is the fault of the picture after %s',
    async (code) => {
      reply = refuse(422, code);
      const error = await changePicture(await photo(), [{ format: 'webp' }]).catch((e) => e);
      expect(resolveUploadErrorStatus(error)).toBe(422);
      expect(resolveUploadErrorMessage(error, undefined, true)).toBe(
        'com_error_files_invalid_image',
      );
      await expect(verifyPicture(await photo())).resolves.toBeNull();
      expect(pictures()).toBe(2);
      expectNothingLocal();
    },
  );

  it('is not sent when it is larger than the service takes', async () => {
    await expect(inspectPicture(Buffer.alloc(LIMIT + 1))).rejects.toMatchObject({
      reason: 'INPUT_LIMIT',
    });
    await expect(inspectPicture(Buffer.alloc(0))).rejects.toMatchObject({
      reason: 'INVALID_PICTURE',
    });
    expect(pictures()).toBe(0);
    expectNothingLocal();
  });
});

describe('an answer that does not fit the question', () => {
  const facts = {
    format: 'webp',
    width: 1,
    height: 1,
    upright: { width: 1, height: 1 },
    orientation: 1,
    pages: 1,
  };
  const claim =
    (content: object, bytes: string | Buffer): Reply =>
    (_req, res, body) => {
      tell(res, body, { facts, changed: true, ...content });
      res.end(bytes);
    };

  it('is not taken for the picture', async () => {
    const png = await sharp(await photo())
      .png()
      .toBuffer();
    const wrong: Reply[] = [
      claim({}, '<html></html>'),
      claim({}, png),
      claim({ facts: { ...facts, format: 'png' } }, png),
      claim({ facts: { ...facts, format: 'svg' } }, png),
      claim({ inputSha256: 'x' }, png),
      claim({ changed: false }, png),
      claim({ facts: { ...facts, width: '1' } }, png),
      (_req, res) => res.end(png),
    ];
    for (const answer of wrong) {
      reply = answer;
      await expect(changePicture(await photo(), [{ format: 'webp' }])).rejects.toThrow(
        /^com_error_files_(invalid_image|pictures_unavailable)$/,
      );
    }
    expectNothingLocal();
  });
});

describe('a service that is away', () => {
  it('is waited for while it starts again', async () => {
    await close();
    const picture = changePicture(await photo(), [{ format: 'webp' }]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await listen(port);
    await expect(picture).resolves.toMatchObject({ facts: { format: 'webp' } });
    expectNothingLocal();
  });

  it('is asked once more after the connection was cut', async () => {
    let calls = 0;
    reply = (...request) => (calls++ ? work : cut)(...request);
    await expect(inspectPicture(await photo())).resolves.toMatchObject({ format: 'jpeg' });
    expect(pictures()).toBe(2);
    asked = [];
    reply = cut;
    await expect(inspectPicture(await photo())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(pictures()).toBe(2);
    expectNothingLocal();
  });

  it('ends in the request to try again, and the next picture does not wait as long', async () => {
    reply = refuse(503, 'UNAVAILABLE');
    hurry();
    const error = await changePicture(await photo(), [{ format: 'webp' }]).catch((e) => e);
    expect(resolveUploadErrorStatus(error)).toBe(503);
    expect(resolveUploadErrorMessage(error, undefined, true)).toBe(UNAVAILABLE);
    expect(pictures()).toBeGreaterThan(2);
    asked = [];
    await expect(inspectPicture(await photo())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(pictures()).toBe(1);
    expectNothingLocal();
    expect(JSON.stringify(jest.mocked(logger.error).mock.calls)).not.toContain(TOKEN);
  });

  it('is given up although every answer takes longer than the whole wait', async () => {
    reply = (...request) => {
      clock += 20_000;
      return refuse(503, 'UNAVAILABLE')(...request);
    };
    await expect(inspectPicture(await photo())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(pictures()).toBe(2);
    expectNothingLocal();
  });

  it('is waited for as long as the settings say', async () => {
    reply = refuse(503, 'UNAVAILABLE');
    setDocumentService({ url, tokenFile, pictureWaitMs: 0 });
    await expect(inspectPicture(await photo())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(pictures()).toBe(1);

    asked = [];
    reply = () => undefined;
    setDocumentService({ url, tokenFile, pictureQuickMs: 1_000 });
    const start = performance.now();
    await expect(
      resizeImageBuffer(await photo(), 'high', undefined, { wait: false }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(pictures()).toBe(1);
    expectNothingLocal();
  });

  it.each([
    [429, 'BUSY'],
    [401, 'UNAUTHORIZED'],
    [400, 'INVALID_REQUEST'],
  ])('is not asked again after %s', async (status, code) => {
    reply = refuse(status, code);
    const error = await inspectPicture(await photo()).catch((e) => e);
    expect(resolveUploadErrorMessage(error, undefined, true)).toBe(UNAVAILABLE);
    expect(pictures()).toBe(1);
    expectNothingLocal();
  });

  it('holds up nothing that does not need the picture', async () => {
    reply = refuse(503, 'UNAVAILABLE');
    const avatar = { userId: 'user', input: await photo(), resolveProxy: () => undefined };
    const error = await resizeAvatar({ ...avatar, wait: false }).catch((e) => e);
    const other = { status: 500, body: { message: 'other' } };
    expect(pictureFailure(error, other)).toEqual({
      status: 503,
      body: { message: UNAVAILABLE },
    });
    await expect(
      resizeImageBuffer(await photo(), 'high', undefined, { wait: false }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(pictures()).toBe(2);
    expect(pictureFailure(new Error('other'), other)).toBe(other);
  });
});

describe('generated images while the service is away', () => {
  const prepare = (input: Buffer, watermark = false) =>
    prepareGeneratedImage(input, {
      toolName: 'gemini_image_gen',
      setting: { watermark: { enabled: watermark, includeMcp: false } },
      resize: resizeImageBuffer,
    });
  beforeEach(() => {
    reply = refuse(503, 'UNAVAILABLE');
    hurry();
  });

  it('are kept as the tool delivered them', async () => {
    const input = await photo();
    const kept = { buffer: input, bytes: input.length, type: 'image/jpeg' };
    expect(await verifyImageBuffer(input, { targetFormat: 'webp' })).toEqual(kept);
    expect(await prepare(input)).toEqual(kept);
    expect(await readImageSize(input)).toEqual({});
    const image_url = { url: `data:image/jpeg;base64,${input.toString('base64')}` };
    expect(await createImageToolArtifact(input)).toEqual({
      content: [{ type: 'image_url', image_url }],
    });
    expectNothingLocal();
  });

  it('are stored without showing the model one that is too large for it', async () => {
    offersPictures = true;
    const input = Buffer.concat([await photo(), Buffer.alloc(4 * 1024 * 1024)]);
    await close();
    const artifact = await createImageToolArtifact(input);
    await listen(port);
    expect(artifact.content).toEqual([]);
    expect(artifact.imageAttachments).toHaveLength(1);
  });

  it('are not saved without a label that is required', async () => {
    await expect(prepare(await photo(), true)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('are not kept when they are something else', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
    await expect(verifyImageBuffer(svg)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('are not edited by area, and the model is told why', async () => {
    const edit = {
      file_id: 'file',
      shapes: [{ type: 'rect' as const, x: 0, y: 0, width: 0.5, height: 0.5 }],
    };
    const failure = await prepareAreaInputs(await photo(), {
      edit,
      mode: 'marked',
      ids: ['file'],
    }).catch((error) => error);
    expect(failure.message).toContain('cannot be processed right now');
    expect(failure.message).not.toContain(ImageEditErrorCode.unsupportedImage);
  });
});

describe('a service that does not know pictures yet', () => {
  it('leaves them to the server and says so once', async () => {
    offersPictures = false;
    await expect(inspectPicture(await photo())).resolves.toMatchObject({ format: 'jpeg' });
    await expect(verifyPicture(await photo())).resolves.not.toBeNull();
    expect(asked).toEqual(['/v1/capabilities']);
    expect(steps.inspectPicture).toHaveBeenCalledTimes(1);
    expect(steps.verifyPicture).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('too old for pictures'));

    /* A minute later it was updated. */
    offersPictures = true;
    clock += 61_000;
    await inspectPicture(await photo());
    expect(pictures()).toBe(1);
  });

  it('is noticed when an older version comes back', async () => {
    await inspectPicture(await photo());
    offersPictures = false;
    reply = refuse(503, 'UNAVAILABLE');
    await expect(inspectPicture(await photo())).resolves.toMatchObject({ format: 'jpeg' });
    expect(steps.inspectPicture).toHaveBeenCalledTimes(1);
  });

  it('is named in the log when LibreChat starts', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
    await checkDocumentService(1);
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining('processed there too'));
    offersPictures = false;
    await checkDocumentService(1);
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining('too old for pictures'));
    setDocumentService({ url, tokenFile, pictures: false });
    await checkDocumentService(1);
    expect(info).toHaveBeenLastCalledWith(
      expect.stringContaining('Pictures are processed inside the LibreChat server'),
    );
  });
});
