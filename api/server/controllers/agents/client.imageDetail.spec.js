const mockEncodeAndFormat = jest.fn().mockResolvedValue({ files: [], image_urls: [] });

jest.mock('~/server/services/Files/images/encode', () => ({
  encodeAndFormat: (...args) => mockEncodeAndFormat(...args),
}));

const AgentClient = require('./client');

describe('AgentClient.addImageURLs - image detail', () => {
  const buildClient = (options) => {
    const client = Object.create(AgentClient.prototype);
    client.options = {
      req: { body: {} },
      endpoint: 'agents',
      agent: { id: 'agent_1', provider: 'openai' },
      ...options,
    };
    return client;
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("forwards the agent's configured detail to the encoder", async () => {
    const client = buildClient({ imageDetail: 'high' });

    await client.addImageURLs({}, [{ file_id: 'f_1' }]);

    expect(mockEncodeAndFormat).toHaveBeenCalledTimes(1);
    expect(mockEncodeAndFormat.mock.calls[0][2]).toEqual(
      expect.objectContaining({ imageDetail: 'high' }),
    );
  });

  it('leaves the detail undefined when the agent configures none, so the encoder falls back', async () => {
    const client = buildClient({});

    await client.addImageURLs({}, [{ file_id: 'f_1' }]);

    expect(mockEncodeAndFormat.mock.calls[0][2].imageDetail).toBeUndefined();
  });

  it.each([
    ['anthropic', 'anthropic'],
    ['google', 'google'],
    ['vertexai', 'google'],
    ['anthropic', 'Gateway'],
    ['openai', 'Compatible'],
  ])('checks stored images against %s on %s', async (provider, endpoint) => {
    const { encodeAndFormatImages } = require('@librechat/api');
    const { Readable } = require('node:stream');
    const bytes = Buffer.alloc(2 * 1024 * 1024);
    const file = {
      file_id: 'stored-image',
      filename: 'scan.png',
      type: 'image/png',
      source: 's3',
      height: 10,
      width: 10,
      filepath: 'scan.png',
      // A legacy size record passes admission. The bytes sent to the model must still fit.
      bytes: 1024 * 1024,
    };
    const fileConfig = { endpoints: { [endpoint]: { fileSizeLimit: 1 } } };
    const client = buildClient({
      agent: { provider, endpoint },
      req: { body: {}, config: { fileConfig } },
    });
    mockEncodeAndFormat.mockImplementationOnce((req, files, params, mode) =>
      encodeAndFormatImages(
        req,
        files,
        params,
        {
          getStrategyFunctions: () => ({ getDownloadStream: async () => Readable.from([bytes]) }),
        },
        mode,
      ),
    );

    await expect(client.processAttachments({}, [file])).rejects.toThrow('is over the 1 MB limit');
  });

  it('checks stored images against vision-capable handoff and parallel agents while skipping text-only ones', async () => {
    const { encodeAndFormatImages } = require('@librechat/api');
    const { Readable } = require('node:stream');
    const bytes = Buffer.alloc(8 * 1024 * 1024);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
    const file = {
      file_id: 'stored-image',
      filename: 'scan.png',
      type: 'image/png',
      source: 's3',
      height: 10,
      width: 10,
      filepath: 'scan.png',
      bytes: bytes.length,
    };
    const runWithRecipients = (agentConfigs) => {
      const client = buildClient({
        agent: { id: 'primary', provider: 'openAI', endpoint: 'openAI' },
        req: { body: {}, config: {} },
      });
      client.agentConfigs = agentConfigs;
      mockEncodeAndFormat.mockImplementationOnce((req, files, params, mode) =>
        encodeAndFormatImages(
          req,
          files,
          params,
          {
            getStrategyFunctions: () => ({ getDownloadStream: async () => Readable.from([bytes]) }),
            httpClient: { get: jest.fn() },
          },
          mode,
        ),
      );
      return client.processAttachments({}, [file]);
    };

    await expect(
      runWithRecipients(new Map([['handoff', { provider: 'anthropic', endpoint: 'anthropic' }]])),
    ).rejects.toThrow('is over the 7.5 MB limit');

    await expect(
      runWithRecipients(
        new Map([['text_only', { provider: 'anthropic', endpoint: 'anthropic', text_only: true }]]),
      ),
    ).resolves.toBeDefined();
  });

  it('still passes the provider and endpoint alongside the detail', async () => {
    const client = buildClient({ imageDetail: 'low' });

    await client.addImageURLs({}, [{ file_id: 'f_1' }]);

    expect(mockEncodeAndFormat.mock.calls[0][2]).toEqual({
      provider: 'openai',
      endpoint: 'agents',
      imageDetail: 'low',
      onSentFile: expect.any(Function),
    });
  });
});
