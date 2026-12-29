const axios = require('axios');

const mockGuardStoredRequest = jest.fn();
const mockWriteGeneratedImageFile = jest.fn();

jest.mock('axios', () => ({
  ...jest.requireActual('axios'),
  post: jest.fn(),
}));
jest.mock('uuid', () => ({ v4: jest.fn(() => 'sd-file-id') }));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn() },
}));
jest.mock('@librechat/agents/langchain/tools', () => ({
  Tool: class {},
}));
jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    verifyBase64Image: jest.fn((...args) => actual.verifyBase64Image(...args)),
    EMPTY_IMAGE_MESSAGE: actual.EMPTY_IMAGE_MESSAGE,
    guardStoredRequest: (...args) => mockGuardStoredRequest(...args),
    configuredRequestBudget: jest.fn(() => ({})),
    getBasePath: jest.fn(() => ''),
    guardAreaEdit: jest.fn((...args) => actual.guardAreaEdit(...args)),
    logToolFailure: jest.fn((...args) => actual.logToolFailure(...args)),
    writeGeneratedImageFile: (...args) => mockWriteGeneratedImageFile(...args),
  };
});
jest.mock('~/config/paths', () => ({
  imageOutput: '/tmp/sd-test/images',
  clientPath: '/tmp/sd-test',
}));

const StableDiffusionAPI = require('../StableDiffusion');

describe('StableDiffusionAPI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses a connect-time SSRF guard for a user-provided endpoint', async () => {
    const error = new Error('SSRF protection: blocked address');
    mockGuardStoredRequest.mockImplementation(() => {
      throw error;
    });
    const tool = new StableDiffusionAPI({
      SD_WEBUI_URL: 'http://127.0.0.1:9000',
      userProvidedAuthFields: new Set(['SD_WEBUI_URL']),
    });

    const result = await tool._call({
      prompt: 'test prompt',
      negative_prompt: 'test negative',
    });

    expect(mockGuardStoredRequest).toHaveBeenCalledWith(
      {},
      'http://127.0.0.1:9000/sdapi/v1/txt2img',
    );
    expect(axios.post).not.toHaveBeenCalled();
    expect(result).toBe('Error making API request.');
  });

  it('passes toolName and imageGeneration config through writeGeneratedImageFile in legacy mode', async () => {
    const fs = require('fs');
    const existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    try {
      const pngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      axios.post.mockResolvedValue({
        data: {
          images: [pngBase64],
          info: JSON.stringify({ width: 1, height: 1, seed: 1, infotexts: ['Steps: 10'] }),
        },
      });
      mockWriteGeneratedImageFile.mockResolvedValue(undefined);

      const imageGeneration = { watermark: { enabled: true, text: 'AI-generated' } };
      const tool = new StableDiffusionAPI({
        override: true,
        isAgent: false,
        userId: 'user-1',
        SD_WEBUI_URL: 'http://localhost:7860',
        req: { config: { fileConfig: { imageGeneration } } },
      });

      const { logger } = require('@librechat/data-schemas');
      const result = await tool._call({ prompt: 'a cat', negative_prompt: '' });

      expect(logger.error).not.toHaveBeenCalled();
      expect(mockWriteGeneratedImageFile).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'stable-diffusion',
          setting: imageGeneration,
        }),
      );
      expect(result).toContain('![generated image]');
    } finally {
      existsSpy.mockRestore();
    }
  });

  it('rejects a truncated PNG answer without saving a broken file', async () => {
    const sharp = require('sharp');
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 37) & 255;
    }
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
      .png()
      .toBuffer();
    const cutPng = png.subarray(0, Math.floor(png.length * 0.4));
    axios.post.mockResolvedValue({
      data: { images: [cutPng.toString('base64')], info: '{}' },
    });

    const tool = new StableDiffusionAPI({
      override: true,
      isAgent: true,
      userId: 'user-1',
      SD_WEBUI_URL: 'http://localhost:7860',
    });

    const [text, artifact] = await tool._call({ prompt: 'a cat', negative_prompt: '' });

    expect(text).toMatch(/^Error: No image was returned/);
    expect(artifact).toEqual({});
    expect(mockWriteGeneratedImageFile).not.toHaveBeenCalled();
  });
});
