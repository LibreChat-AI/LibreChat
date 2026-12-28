const { GoogleGenAI } = require('@google/genai');
const { logger } = require('@librechat/data-schemas');
const { restoreImageArea } = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const createGeminiImageTool = require('../GeminiImageGen');

jest.mock('@google/genai', () => ({ GoogleGenAI: jest.fn() }));
jest.mock('~/server/services/Files/strategies', () => ({ getStrategyFunctions: jest.fn() }));
jest.mock('~/models', () => ({
  spendTokens: jest.fn(),
  getFiles: jest.fn().mockResolvedValue([]),
}));

const SECRET = 'PRIVATE-PROVIDER-DETAIL';
const FALLBACK = 'Error: The tool request failed.';
const EMPTY_ARTIFACT = { content: [], file_ids: [] };

const providerError = (status) =>
  Object.assign(new Error(JSON.stringify({ error: { code: status, message: SECRET } })), {
    status,
  });

const failGeneration = (error) =>
  GoogleGenAI.mockImplementation(() => ({
    models: { generateContent: jest.fn().mockRejectedValue(error) },
  }));

const createTool = (fields = {}) =>
  createGeminiImageTool({
    isAgent: true,
    req: { user: { id: 'user-1' } },
    userId: 'user-1',
    GEMINI_API_KEY: 'gemini-key',
    ...fields,
  });

const run = async (tool) => {
  const [content, artifact] = await tool.func({ prompt: 'a cat' });
  return { text: content.map((part) => part.text).join('\n'), artifact };
};

/** True when any logged argument, including an error message, carries the text. */
const logged = (text) =>
  [logger.warn, logger.error, logger.info, logger.debug]
    .flatMap((method) => method.mock.calls.flat())
    .some((arg) => `${arg instanceof Error ? arg.message : JSON.stringify(arg)}`.includes(text));

describe('GeminiImageGen approved error text', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    jest.restoreAllMocks();
    for (const method of ['warn', 'error', 'info', 'debug']) {
      jest.spyOn(logger, method).mockImplementation(() => logger);
    }
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('words a failing generation from its status, never the provider message', async () => {
    failGeneration(providerError(403));

    const { text, artifact } = await run(createTool());

    expect(text).toBe(
      'Error: Gemini image generation rejected the configured credentials (status 403).',
    );
    expect(artifact).toEqual(EMPTY_ARTIFACT);
    expect(logger.warn).toHaveBeenCalledWith('[Gemini image generation] Tool request failed', {
      status: 403,
    });
    expect(logged(SECRET)).toBe(false);
  });

  it('returns the stable fallback for a generation failure without a status', async () => {
    failGeneration(new Error(`socket hang up ${SECRET}`));

    const { text, artifact } = await run(createTool());

    expect(text).toBe(FALLBACK);
    expect(artifact).toEqual(EMPTY_ARTIFACT);
    expect(logged(SECRET)).toBe(false);
  });

  it('returns the stable fallback when the client cannot be created', async () => {
    GoogleGenAI.mockImplementation(() => {
      throw new Error(`invalid credentials ${SECRET}`);
    });

    const { text, artifact } = await run(createTool());

    expect(text).toBe(FALLBACK);
    expect(artifact).toEqual(EMPTY_ARTIFACT);
    expect(logged(SECRET)).toBe(false);
  });

  it('refuses an area-edit turn with plain text and sends nothing to Gemini', async () => {
    const file = { file_id: 'pic-1', source: 'local', type: 'image/png', width: 64, height: 64 };
    const shapes = [{ type: 'rect', x: 0, y: 0, width: 0.5, height: 0.5 }];
    const generateContent = jest.fn();
    GoogleGenAI.mockClear();
    GoogleGenAI.mockImplementation(() => ({ models: { generateContent } }));
    getStrategyFunctions.mockClear();

    const geminiOnlyReq = {
      user: { id: 'user-1' },
      config: {},
      body: { endpointOption: { agent: Promise.resolve({ tools: ['gemini_image_gen'] }) } },
    };
    await restoreImageArea(geminiOnlyReq, { file_id: 'pic-1', shapes }, async () => [file]);
    const geminiOnlyTool = createTool({ req: geminiOnlyReq, imageFiles: [file] });
    const [onlyContent, onlyArtifact] = await geminiOnlyTool.func({
      prompt: 'a cat',
      image_ids: ['pic-1'],
    });
    expect(onlyContent.map((part) => part.text).join('\n')).toBe(
      'Error: The selected image area cannot be applied (image_edit_not_supported). Do not edit the image; tell the user.',
    );
    expect(onlyArtifact).toEqual(EMPTY_ARTIFACT);

    const mixedReq = {
      user: { id: 'user-1' },
      config: {},
      body: {
        endpointOption: {
          agent: Promise.resolve({ tools: ['image_gen_oai', 'gemini_image_gen'] }),
        },
      },
    };
    await restoreImageArea(mixedReq, { file_id: 'pic-1', shapes }, async () => [file]);
    const mixedTool = createTool({ req: mixedReq, imageFiles: [file] });
    const [firstContent, firstArtifact] = await mixedTool.func({
      prompt: 'a cat',
      image_ids: ['pic-1'],
    });
    expect(firstContent.map((part) => part.text).join('\n')).toBe(
      'Error: The user selected an area of image pic-1, which `gemini_image_gen` cannot edit. Call `image_edit_oai` with "pic-1" in image_ids instead.',
    );
    expect(firstArtifact).toEqual(EMPTY_ARTIFACT);

    const [secondContent, secondArtifact] = await mixedTool.func({
      prompt: 'a cat',
      image_ids: ['pic-1'],
    });
    expect(secondContent.map((part) => part.text).join('\n')).toBe(
      'Error: The selected image area could not be edited. Do not call any image tool again; tell the user.',
    );
    expect(secondArtifact).toEqual(EMPTY_ARTIFACT);

    expect(GoogleGenAI).not.toHaveBeenCalled();
    expect(generateContent).not.toHaveBeenCalled();
    expect(getStrategyFunctions).not.toHaveBeenCalled();
  });

  it('keeps its configuration guidance without naming the service account path', async () => {
    process.env.GOOGLE_SERVICE_KEY_FILE = `/missing/${SECRET}/auth.json`;

    const { text } = await run(createTool({ GEMINI_API_KEY: undefined, GOOGLE_KEY: undefined }));

    expect(text).toBe(
      'Error: Gemini Image Generation requires one of: user-provided API key, GEMINI_API_KEY or GOOGLE_KEY env var, or a valid Google service account.',
    );
    expect(text).not.toContain('/missing/');
    expect(GoogleGenAI).not.toHaveBeenCalled();
  });

  it('skips a deleted context picture on an ordinary turn and proceeds with generation', async () => {
    const { Readable } = require('stream');
    const sharp = require('sharp');
    const validPng = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#112233' },
    })
      .png()
      .toBuffer();
    const secretPath = '/srv/private/uploads/deleted-context.png';
    const enoent = Object.assign(
      new Error(`ENOENT: no such file or directory, open '${secretPath}'`),
      { code: 'ENOENT' },
    );
    getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(
        async () =>
          new Readable({
            read() {
              this.destroy(enoent);
            },
          }),
      ),
    });
    const generateContent = jest.fn().mockResolvedValue({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: validPng.toString('base64') } }],
          },
        },
      ],
    });
    GoogleGenAI.mockImplementation(() => ({ models: { generateContent } }));

    const missing = {
      file_id: 'old-pic',
      source: 'local',
      filepath: '/images/deleted-context.png',
      type: 'image/png',
      width: 8,
      height: 8,
    };
    const tool = createTool({ imageFiles: [missing] });
    const [content, artifact] = await tool.func({ prompt: 'a cat', image_ids: ['old-pic'] });
    const text = content.map((part) => part.text).join('\n');

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(text).toContain('Gemini displayed an image.');
    expect(text).not.toContain(secretPath);
    expect(artifact.content).toHaveLength(1);
  });

  it('rejects a truncated PNG answer from Gemini with the plain error and no image', async () => {
    const sharp = require('sharp');
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 37) & 255;
    }
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const cutPng = png.subarray(0, Math.floor(png.length * 0.4));
    GoogleGenAI.mockImplementation(() => ({
      models: {
        generateContent: jest.fn().mockResolvedValue({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'image/png', data: cutPng.toString('base64') } }],
              },
            },
          ],
        }),
      },
    }));

    const { text, artifact } = await run(createTool());

    expect(text).toMatch(/^Error: No image was returned/);
    expect(artifact).toEqual(EMPTY_ARTIFACT);
  });

  it.each([
    ['avif', 'image/avif'],
    ['tiff', 'image/tiff'],
  ])('converts %s provider output to PNG as before', async (format, mimeType) => {
    const sharp = require('sharp');
    const source = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#336699' },
    })
      .toFormat(format)
      .toBuffer();
    GoogleGenAI.mockImplementation(() => ({
      models: {
        generateContent: jest.fn().mockResolvedValue({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType, data: source.toString('base64') } }],
              },
            },
          ],
        }),
      },
    }));

    const { text, artifact } = await run(createTool({ imageOutputType: 'png' }));

    expect(text).toContain('Gemini displayed an image.');
    expect(artifact.content).toHaveLength(1);
    expect(artifact.content[0].image_url.url).toMatch(/^data:image\/png;base64,/);
  });
});
