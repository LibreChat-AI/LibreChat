import sharp from 'sharp';
import { Readable } from 'node:stream';
import { ImageEditErrorCode } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ImageAreaConfig } from './capability';
import type { AreaSourceFile } from './turn';
import { createImageAreaGate, getImageArea, rejectImageArea, restoreImageArea } from './turn';
import { planAreaEdit } from './tool';

const files: Array<AreaSourceFile & { user: string }> = [
  { file_id: 'mine', user: 'ana', type: 'image/png', width: 64, height: 64, bytes: 100 },
  { file_id: 'theirs', user: 'bo', type: 'image/png', width: 64, height: 64, bytes: 100 },
  { file_id: 'drawing', user: 'ana', type: 'image/svg+xml', width: 64, height: 64, bytes: 100 },
  { file_id: 'huge', user: 'ana', type: 'image/png', width: 9000, height: 9000, bytes: 100 },
  { file_id: 'long', user: 'ana', type: 'image/png', width: 40000, height: 600, bytes: 100 },
  { file_id: 'other-org', user: 'ana', tenantId: 'b', type: 'image/png', width: 64, height: 64 },
  {
    file_id: 'expired',
    user: 'ana',
    type: 'image/png',
    width: 64,
    height: 64,
    expiredAt: new Date(0),
  },
  { file_id: 'remote', user: 'ana', type: 'image/png', width: 64, height: 64, source: 'openai' },
  { file_id: 'bucket', user: 'ana', type: 'image/png', width: 64, height: 64, source: 's3' },
];

const getFiles = async ({ user, file_id }: { user: string; file_id: string }) =>
  files.filter((file) => file.user === user && file.file_id === file_id);

const rect = { type: 'rect', x: 0, y: 0, width: 0.5, height: 0.5 };
const edit = (file_id: string) => ({ file_id, shapes: [rect] });

/** The turn's agent, as the endpoint options hand it to the check. */
const agent = (tools: string[] = ['image_gen_oai']) => ({ agent: Promise.resolve({ tools }) });

async function admit(body: object, stored?: object) {
  const req = {
    user: { id: 'ana' },
    body: { endpointOption: agent(), ...body },
  } as unknown as Request;
  const sent: { status?: number; body?: { code?: string } } = {};
  const res = {
    status(status: number) {
      sent.status = status;
      return this;
    },
    json(value: { code?: string }) {
      sent.body = value;
    },
  } as unknown as Response;
  let admitted = false;
  const gate = createImageAreaGate({
    getFiles,
    getMessages: async ({ messageId }) => {
      if (messageId === 'unsaved') {
        return [];
      }
      return messageId === 'reply' ? [{ parentMessageId: 'm1' }] : [{ imageEdit: stored }];
    },
  });
  await gate(req, res, () => {
    admitted = true;
  });
  return { admitted, sent, area: getImageArea(req) };
}

describe('image area admission', () => {
  it.each([1, 2])('checks a %i-frame WebP before starting a model', async (pages) => {
    const pixels = Buffer.alloc(8 * 8 * 3 * pages);
    pixels.fill(255, 8 * 8 * 3);
    const webp = await sharp(pixels, {
      raw: { width: 8, height: 8 * pages, pageHeight: 8, channels: 3 },
    })
      .webp()
      .toBuffer();
    const req = {
      user: { id: 'ana' },
      body: { endpointOption: agent(), imageEdit: edit('mine') },
    } as unknown as Request;
    let download: AbortSignal | undefined;
    const gate = createImageAreaGate({
      getMessages: async () => [],
      getFiles: async () => [
        {
          file_id: 'mine',
          type: 'image/webp',
          width: 8,
          height: 8,
          source: 'local',
          filepath: 'mine.webp',
        },
      ],
      getStrategyFunctions: () => ({
        getDownloadStream: async (_req, _path, { signal }) => {
          download = signal;
          return Readable.from([webp.subarray(0, 9), webp.subarray(9)]);
        },
      }),
    });
    const sent: { code?: ImageEditErrorCode } = {};
    await gate(req, response(sent), () => {});
    expect(download?.aborted).toBe(true);
    expect(sent.code).toBe(pages === 1 ? undefined : ImageEditErrorCode.unsupportedImage);
    expect(getImageArea(req)?.ok === true).toBe(pages === 1);
  });

  it('admits an area of the person’s own image', async () => {
    const { admitted, area } = await admit({ imageEdit: edit('mine') });
    expect(admitted).toBe(true);
    expect(area).toEqual({ ok: true, edit: edit('mine') });
  });

  it('leaves a message without an area alone', async () => {
    const { admitted, area } = await admit({ text: 'hello' });
    expect(admitted).toBe(true);
    expect(area).toBeUndefined();
  });

  it.each([
    ['another person’s image', 'theirs', ImageEditErrorCode.sourceNotFound],
    ['an image of another organization', 'other-org', ImageEditErrorCode.sourceNotFound],
    ['a deleted image', 'gone', ImageEditErrorCode.sourceNotFound],
    ['an SVG', 'drawing', ImageEditErrorCode.unsupportedImage],
    ['an image over the pixel limit', 'huge', ImageEditErrorCode.imageTooLarge],
    ['an image too long to draw a mask for', 'long', ImageEditErrorCode.imageTooLarge],
    ['an image past its retention', 'expired', ImageEditErrorCode.sourceNotFound],
    ['an image the tools cannot read', 'remote', ImageEditErrorCode.unsupportedImage],
  ])('refuses %s before the model runs', async (_name, file_id, code) => {
    const { admitted, sent } = await admit({ imageEdit: edit(file_id) });
    expect(admitted).toBe(false);
    expect(sent).toEqual({ status: 400, body: expect.objectContaining({ code }) });
  });

  it.each([
    ['no shapes', []],
    ['a rectangle outside the image', [{ ...rect, x: 0.8 }]],
    ['a rectangle too thin to select a pixel', [{ ...rect, width: 1e-12 }]],
    ['a brush too thin to select a pixel', [{ type: 'brush', size: 1e-12, points: [[0.5, 0.5]] }]],
    ['a huge brush', [{ type: 'brush', size: 1e308, points: [[0.5, 0.5]] }]],
    ['a point outside the image', [{ type: 'brush', size: 0.1, points: [[2, 0.5]] }]],
    [
      'too many points',
      Array.from({ length: 6 }, () => ({
        type: 'brush',
        size: 0.1,
        points: Array.from({ length: 1000 }, () => [0.5, 0.5]),
      })),
    ],
  ])('refuses %s', async (_name, shapes) => {
    const { sent } = await admit({ imageEdit: { file_id: 'mine', shapes } });
    expect(sent.body?.code).toBe(ImageEditErrorCode.invalid);
  });

  it('uses the stored area of a regenerated message, not the request’s', async () => {
    const body = { overrideParentMessageId: 'm1', conversationId: 'c1', imageEdit: edit('theirs') };
    const { area } = await admit(body, edit('mine'));
    expect(area).toEqual({ ok: true, edit: edit('mine') });
  });

  it('admits an image kept in object storage', async () => {
    expect((await admit({ imageEdit: edit('bucket') })).admitted).toBe(true);
  });

  it('gives a regenerated message without an area none', async () => {
    const body = { overrideParentMessageId: 'm1', conversationId: 'c1' };
    const { admitted, area } = await admit(body);
    expect(admitted).toBe(true);
    expect(area).toBeUndefined();
  });

  it('refuses an area a replayed message cannot take from the request', async () => {
    const body = { overrideParentMessageId: 'm1', conversationId: 'c1', imageEdit: edit('mine') };
    const { admitted, sent } = await admit(body);
    expect(admitted).toBe(false);
    expect(sent.body?.code).toBe(ImageEditErrorCode.invalid);
  });

  it('checks the area a resent message brings when its first send saved nothing', async () => {
    const body = { overrideParentMessageId: 'unsaved', conversationId: 'c1' };
    const own = await admit({ ...body, imageEdit: edit('mine') });
    expect(own.area).toEqual({ ok: true, edit: edit('mine') });

    const other = await admit({ ...body, imageEdit: edit('theirs') });
    expect(other.admitted).toBe(false);
    expect(other.sent.body?.code).toBe(ImageEditErrorCode.sourceNotFound);
  });
});

type Setup = { tools?: string[]; config?: ImageAreaConfig; addedConvo?: object };

/** `applied` when the image tool gets the area, else the code that stopped the request. */
type Outcome = 'applied' | ImageEditErrorCode;

const bodyOf = ({ tools, addedConvo }: Setup) => ({ endpointOption: agent(tools), addedConvo });

function response(sent: { code?: ImageEditErrorCode }) {
  const res = {
    status: () => res,
    json: (value: { code: ImageEditErrorCode }) => {
      sent.code = value.code;
      return res;
    },
  };
  return res as unknown as Response;
}

/** What the image tool does with the decision the turn was given. */
function atTool(req: Request & { config?: ImageAreaConfig }): Outcome {
  try {
    return planAreaEdit(req, 'image_edit_oai', ['mine']) ? 'applied' : ImageEditErrorCode.invalid;
  } catch (error) {
    const code = Object.values(ImageEditErrorCode).find((value) =>
      (error as Error).message.includes(value),
    );
    return code ?? ImageEditErrorCode.checkFailed;
  }
}

async function throughGate(setup: Setup, body: object): Promise<Outcome> {
  const req = {
    user: { id: 'ana' },
    body: { ...bodyOf(setup), ...body },
    config: setup.config,
  } as unknown as Request & { config?: ImageAreaConfig };
  const sent: { code?: ImageEditErrorCode } = {};
  const gate = createImageAreaGate({
    getFiles,
    getMessages: async ({ conversationId, messageId }) => {
      if (conversationId !== 'c1') {
        return [];
      }
      return messageId === 'reply' ? [{ parentMessageId: 'm1' }] : [{ imageEdit: edit('mine') }];
    },
  });
  await gate(req, response(sent), () => {});
  return sent.code ?? atTool(req);
}

const replay = { conversationId: 'c1' };

const ways: Record<string, (setup: Setup) => Promise<Outcome>> = {
  'a new message': (setup) => throughGate(setup, { imageEdit: edit('mine') }),
  'a regeneration': (setup) => throughGate(setup, { ...replay, overrideParentMessageId: 'm1' }),
  'a regeneration naming its chat in overrideConvoId': (setup) =>
    throughGate(setup, {
      conversationId: 'new',
      overrideConvoId: 'c1__0',
      overrideParentMessageId: 'm1',
    }),
  'an edited reply': (setup) =>
    throughGate(setup, { ...replay, responseMessageId: 'reply', editedContent: { index: 0 } }),
  'a continued reply': (setup) =>
    throughGate(setup, {
      ...replay,
      isContinued: true,
      responseMessageId: 'reply',
      editedContent: { index: 0 },
    }),
  'a resumed approval': async (setup) => {
    const req = {
      user: { id: 'ana' },
      body: bodyOf(setup),
      config: setup.config,
    } as unknown as Request & { config?: ImageAreaConfig };
    await restoreImageArea(req, edit('mine'), getFiles);
    return atTool(req);
  },
};

describe.each(Object.entries(ways))('an area through %s', (_way, send) => {
  it.each<[string, Setup, Outcome]>([
    ['is applied by an OpenAI image agent', {}, 'applied'],
    [
      'is applied when the admin includes the toolkit of the listed tool',
      { tools: ['image_edit_oai'], config: { includedTools: ['image_gen_oai'] } },
      'applied',
    ],
    [
      'is refused when the admin filters the toolkit of the listed tool',
      { tools: ['image_edit_oai'], config: { filteredTools: ['image_gen_oai'] } },
      ImageEditErrorCode.notSupported,
    ],
    [
      'is refused with the setting off',
      { config: { imageEdit: { area: 'off' } } },
      ImageEditErrorCode.notSupported,
    ],
    [
      'is refused by an agent without such a tool',
      { tools: ['flux'] },
      ImageEditErrorCode.notSupported,
    ],
    [
      'is refused with the tools capability off',
      { config: { endpoints: { agents: { capabilities: [] } } } },
      ImageEditErrorCode.notSupported,
    ],
    [
      'is refused beside a second model',
      { addedConvo: { model: 'm' } },
      ImageEditErrorCode.notSupported,
    ],
  ])('%s', async (_name, setup, outcome) => {
    await expect(send(setup)).resolves.toBe(outcome);
  });
});

describe('image area on a running response', () => {
  const send = (body: object, area?: 'off') => {
    const req = { body, config: { imageEdit: area && { area } } } as unknown as Request;
    const sent: { code?: ImageEditErrorCode; passed: boolean } = { passed: false };
    rejectImageArea(req, response(sent), () => {
      sent.passed = true;
    });
    return sent;
  };

  it.each([
    [undefined, ImageEditErrorCode.notQueueable],
    ['off' as const, ImageEditErrorCode.notSupported],
  ])('refuses a steer or queued turn with an area, setting %s', (area, code) => {
    expect(send({ text: 'edit', imageEdit: edit('mine') }, area)).toEqual({ code, passed: false });
  });

  it('leaves one without an area alone', () => {
    expect(send({ text: 'hello' }, 'off').passed).toBe(true);
  });
});
