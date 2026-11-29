import { clipToolsSchema } from 'librechat-data-provider';
import type { MediaBilling } from '~/media/billing';
import type { ServerRequest } from '~/types';
import { createClipWizard } from './index';
import { sniffImage } from './sceneImage';
import { parseClipInput } from '../scene';
import { createWizardLlm } from './llm';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const pngOf = (w: number, h: number): Buffer =>
  Buffer.concat([SIG, u32(13), Buffer.from('IHDR'), u32(w), u32(h), Buffer.alloc(16)]);
const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const jpegOf = (w: number, h: number): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]),
    u16(h),
    u16(w),
    Buffer.alloc(16),
  ]);
const webpXOf = (w: number, h: number): Buffer => {
  const dims = Buffer.alloc(6);
  dims.writeUIntLE(w - 1, 0, 3);
  dims.writeUIntLE(h - 1, 3, 3);
  return Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from('VP8X'),
    Buffer.alloc(8),
    dims,
    Buffer.alloc(8),
  ]);
};
const PNG = pngOf(64, 48);
const JPEG = jpegOf(64, 48);
const WEBP = webpXOf(64, 48);

const config = (sceneImages: Record<string, unknown> = { svg: true, upload: true }) => ({
  clipTools: { wizard: { enabled: true, access: 'everyone', sceneImages } },
  modelSpecs: {
    list: [{ name: 'fast', label: 'Fast', preset: { endpoint: 'OpenRouter', model: 'google/fast' } }],
  },
  balance: { enabled: true },
  endpoints: {
    custom: [
      {
        name: 'OpenRouter',
        apiKey: 'sk-test',
        baseURL: 'https://openrouter.ai/api/v1',
        models: { default: ['x'] },
        priceMultiplier: 1,
      },
    ],
  },
});

const req = (body: unknown, sceneImages?: Record<string, unknown>, id = 'u1') =>
  ({ user: { id }, config: config(sceneImages), body }) as unknown as ServerRequest;

const code = (reply: { body: unknown }) => (reply.body as { error?: { code: string } }).error?.code;

function build(answers: Array<{ status?: number; content?: string }> = []) {
  let open = 0;
  const billing: MediaBilling = {
    hold: jest.fn(async () => {
      open += 1;
      let done = false;
      return {
        release: jest.fn(async () => {
          if (!done) {
            done = true;
            open -= 1;
          }
        }),
      };
    }),
    record: jest.fn(async () => undefined),
    refund: jest.fn(async () => true),
  };
  const queue = [...answers];
  const fetchLlm = jest.fn(async () => {
    const next = queue.shift() ?? { status: 500 };
    return new Response(
      JSON.stringify(
        next.content != null
          ? {
              choices: [{ message: { content: next.content } }],
              usage: { prompt_tokens: 100, completion_tokens: 100 },
            }
          : { error: 'provider said sk-secret' },
      ),
      { status: next.status ?? 200 },
    );
  });
  const llm = createWizardLlm({
    billing,
    getMultiplier: (() => 2) as never,
    getEndpointTokenConfig: async () => undefined,
    fetch: fetchLlm as never,
  });
  const saveUpload = jest.fn(async () => ({ file_id: 'file-1' }));
  const wizard = createClipWizard({
    createMediaJob: jest.fn(),
    countPendingMediaJobs: jest.fn(async () => 0),
    findBalanceByUser: async () => ({ packId: 'starter' }),
    loadImage: jest.fn(async () => null),
    loadAudio: jest.fn(async () => null),
    llm,
    saveUpload,
    env: {},
  });
  return { wizard, billing, saveUpload, open: () => open };
}

describe('sniffImage', () => {
  it('reads the type from the bytes only', () => {
    expect(sniffImage(PNG)?.mime).toBe('image/png');
    expect(sniffImage(JPEG)?.mime).toBe('image/jpeg');
    expect(sniffImage(WEBP)?.mime).toBe('image/webp');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a' + 'x'.repeat(30)))).toBeNull();
    expect(sniffImage(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
  });
});

describe('scene upload', () => {
  it('saves a real png as the user\'s file and returns its id', async () => {
    const { wizard, saveUpload } = build();
    const reply = await wizard.sceneUpload(req({ base64: PNG.toString('base64'), filename: 'x.svg' }));
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ fileId: 'file-1', mime: 'image/png' });
    const [owner, file] = saveUpload.mock.calls[0] as unknown as [ServerRequest, { type: string; filename: string }];
    expect(owner.user?.id).toBe('u1');
    expect(file.type).toBe('image/png');
    expect(file.filename).toBe('clip-scene.png');
  });

  it('refuses a file whose bytes are not png, jpeg or webp, whatever its name says', async () => {
    const { wizard, saveUpload } = build();
    for (const bytes of [Buffer.from('<svg xmlns="x"><script>1</script></svg>' + ' '.repeat(20)), Buffer.from('GIF89a' + 'x'.repeat(30))]) {
      const reply = await wizard.sceneUpload(req({ base64: bytes.toString('base64'), filename: 'cat.png' }));
      expect(reply.status).toBe(422);
      expect(code(reply)).toBe('invalid_image');
    }
    expect(saveUpload).not.toHaveBeenCalled();
  });

  it('refuses pictures that declare too many pixels or none, from the header alone', async () => {
    const { wizard, saveUpload } = build();
    const cases = [pngOf(60000, 60000), pngOf(0, 10), jpegOf(9000, 100), webpXOf(8000, 8000), Buffer.concat([SIG, Buffer.alloc(32)])];
    for (const bytes of cases) {
      const reply = await wizard.sceneUpload(req({ base64: bytes.toString('base64') }));
      expect(code(reply)).toBe('invalid_image');
    }
    const ok = await wizard.sceneUpload(req({ base64: webpXOf(1920, 1080).toString('base64') }));
    expect(ok.status).toBe(200);
    expect(saveUpload).toHaveBeenCalledTimes(1);
  });

  it('refuses a file over the size cap and non base64 input', async () => {
    const { wizard, saveUpload } = build();
    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024 + 1)]);
    const over = await wizard.sceneUpload(req({ base64: big.toString('base64') }, { upload: true, maxUploadMb: 1 }));
    expect(code(over)).toBe('invalid_image');
    const bad = await wizard.sceneUpload(req({ base64: '!!!not base64!!!!!!!' }));
    expect(code(bad)).toBe('invalid_request');
    expect(saveUpload).not.toHaveBeenCalled();
  });

  it('is off until the owner turns it on', async () => {
    const { wizard } = build();
    const reply = await wizard.sceneUpload(req({ base64: PNG.toString('base64') }, {}));
    expect(code(reply)).toBe('unavailable');
  });
});

describe('scene svg', () => {
  const body = { modelId: 'fast', prompt: 'a lighthouse at dusk' };
  const hostile =
    '<svg viewBox="0 0 10 10"><script>alert(1)</script><rect width="5" height="5" onclick="x()" fill="red"/></svg>';

  it('returns a sanitized SVG and charges once', async () => {
    const { wizard, billing, open } = build([{ content: `Here:\n${hostile}` }]);
    const reply = await wizard.sceneSvg(req(body));
    expect(reply.status).toBe(200);
    const { svg } = reply.body as { svg: string };
    expect(svg).toContain('<rect');
    expect(svg).not.toMatch(/script|onclick|alert/);
    expect(billing.record).toHaveBeenCalledTimes(1);
    expect(open()).toBe(0);
  });

  it('charges nothing and releases the hold when the provider fails', async () => {
    const { wizard, billing, open } = build([{ status: 500 }, { status: 500 }]);
    const reply = await wizard.sceneSvg(req(body));
    expect(reply.status).toBe(502);
    expect(JSON.stringify(reply.body)).not.toContain('sk-secret');
    expect(billing.record).not.toHaveBeenCalled();
    expect(open()).toBe(0);
  });

  it('charges nothing when no usable SVG comes back', async () => {
    const { wizard, billing } = build([{ content: 'no picture' }, { content: '<svg><!DOCTYPE x></svg>' }]);
    const reply = await wizard.sceneSvg(req(body));
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(billing.record).not.toHaveBeenCalled();
  });

  it('is off by default', async () => {
    const { wizard } = build();
    expect(code(await wizard.sceneSvg(req(body, {})))).toBe('unavailable');
  });
});

describe('scene prompt', () => {
  const storyboard = {
    title: 't',
    scenes: [
      { type: 'hook', narration: 'first' },
      { type: 'image', narration: 'a lighthouse at dusk', image: { source: 'svg', svg: '<svg/>' } },
      { type: 'outro', narration: 'last' },
    ],
  };
  const body = { modelId: 'fast', storyboard, scene: 1 };

  it('writes a description from the neighbours and charges once', async () => {
    const { wizard, billing, open } = build([{ content: '{"description":" A lighthouse at dusk, flat style. "}' }]);
    const reply = await wizard.scenePrompt(req(body));
    expect(reply.status).toBe(200);
    expect((reply.body as { prompt: string }).prompt).toBe('A lighthouse at dusk, flat style.');
    expect(billing.record).toHaveBeenCalledTimes(1);
    expect(open()).toBe(0);
  });

  it('refuses a scene that does not exist and an unknown model', async () => {
    const { wizard, billing } = build([{ content: '{"description":"x"}' }]);
    expect(code(await wizard.scenePrompt(req({ ...body, scene: 7 })))).toBe('invalid_request');
    expect(code(await wizard.scenePrompt(req({ ...body, modelId: 'nope' })))).toBe('model_unavailable');
    expect(billing.hold).not.toHaveBeenCalled();
  });

  it('charges nothing when the provider fails or the answer is unusable', async () => {
    const failed = build([{ status: 500 }]);
    expect(code(await failed.wizard.scenePrompt(req(body)))).toBe('provider_failed');
    expect(failed.billing.record).not.toHaveBeenCalled();
    expect(failed.open()).toBe(0);
    const junk = build([{ content: 'no json' }, { content: 'still none' }, { content: 'nope' }]);
    const reply = await junk.wizard.scenePrompt(req(body));
    expect(reply.status).not.toBe(200);
    expect(junk.billing.record).not.toHaveBeenCalled();
  });

  it('does not leak provider text', async () => {
    const { wizard } = build([{ status: 500 }]);
    expect(JSON.stringify((await wizard.scenePrompt(req(body))).body)).not.toContain('sk-secret');
  });
});

describe('svg scene source', () => {
  const board = (svg: unknown) => ({
    title: 'T',
    scenes: [{ type: 'image', duration_sec: 3, image: { source: 'svg', svg } }],
  });
  const on = clipToolsSchema.parse({ wizard: { sceneImages: { svg: true } } });

  it('is refused while the lever is off', () => {
    const parsed = parseClipInput({ ...board('<svg viewBox="0 0 1 1"></svg>'), audio: { mode: 'none' } }, clipToolsSchema.parse({}));
    expect('errors' in parsed).toBe(true);
  });

  it('stores the sanitized markup, not the input', () => {
    const parsed = parseClipInput(
      { ...board('<svg viewBox="0 0 1 1"><script>1</script><rect width="1" height="1"/></svg>'), audio: { mode: 'none' } },
      on,
    );
    if ('errors' in parsed) {
      throw new Error(parsed.errors.join());
    }
    const ref = parsed.images[0];
    expect(ref.source).toBe('svg');
    expect(ref.source === 'svg' && ref.svg).not.toContain('script');
  });

  it('refuses unusable SVG', () => {
    const parsed = parseClipInput({ ...board('<!DOCTYPE svg><svg/>'), audio: { mode: 'none' } }, on);
    expect('errors' in parsed).toBe(true);
  });
});
