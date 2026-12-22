const axios = require('axios');

const mockApplySSRFSafeAgentIfDirect = jest.fn();
const mockWriteGeneratedImageFile = jest.fn();

jest.mock('axios', () => ({ post: jest.fn() }), { virtual: true });
jest.mock('uuid', () => ({ v4: jest.fn(() => 'sd-file-id') }), { virtual: true });
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn() },
}));
jest.mock(
  '@librechat/agents/langchain/tools',
  () => ({
    Tool: class {},
  }),
  { virtual: true },
);
jest.mock(
  'librechat-data-provider',
  () => ({
    ContentTypes: {},
    FileContext: {},
  }),
  { virtual: true },
);
jest.mock('@librechat/api', () => ({
  applySSRFSafeAgentIfDirect: (...args) => mockApplySSRFSafeAgentIfDirect(...args),
  configuredRequestBudget: jest.fn(() => ({})),
  getBasePath: jest.fn(() => ''),
  writeGeneratedImageFile: (...args) => mockWriteGeneratedImageFile(...args),
}));
jest.mock(
  '~/config/paths',
  () => ({ imageOutput: '/tmp/sd-test/images', clientPath: '/tmp/sd-test' }),
  { virtual: true },
);

const StableDiffusionAPI = require('../StableDiffusion');

describe('StableDiffusionAPI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses a connect-time SSRF guard for a user-provided endpoint', async () => {
    const error = new Error('SSRF protection: blocked address');
    mockApplySSRFSafeAgentIfDirect.mockImplementation(() => {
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

    expect(mockApplySSRFSafeAgentIfDirect).toHaveBeenCalledWith(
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

      const result = await tool._call({ prompt: 'a cat', negative_prompt: '' });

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
});
