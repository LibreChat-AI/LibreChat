import { Providers } from '@librechat/agents';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import { encodeAndFormatVideos } from './video';

jest.mock('~/files/validation', () => ({
  validateVideo: jest.fn(),
}));

jest.mock('./utils', () => ({
  getFileStream: jest.fn(),
  getConfiguredFileSizeLimit: jest.fn(),
  isConfiguredProviderMediaType: jest.fn(),
  skipMissingAttachment: jest.requireActual('./utils').skipMissingAttachment,
}));

jest.mock('./memoryGuard', () => ({
  runGuardedEncode: jest.fn((_bytes: number, fn: () => unknown) => fn()),
}));

import { validateVideo } from '~/files/validation';
import { getFileStream, isConfiguredProviderMediaType } from './utils';
import { Types } from 'mongoose';

const mockedValidateVideo = validateVideo as jest.MockedFunction<typeof validateVideo>;
const mockedGetFileStream = getFileStream as jest.MockedFunction<typeof getFileStream>;
const mockedIsConfigured = isConfiguredProviderMediaType as jest.MockedFunction<
  typeof isConfiguredProviderMediaType
>;

const createMockFile = (type = 'video/mp4'): IMongoFile =>
  ({
    _id: new Types.ObjectId(),
    file_id: 'video-1',
    filename: 'clip.mp4',
    filepath: '/uploads/clip.mp4',
    type,
    bytes: 1024,
    source: 'local',
    user: 'user-1',
    object: 'file',
    usage: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  }) as unknown as IMongoFile;

const req = { config: {} } as unknown as ServerRequest;
const getStrategyFunctions = jest.fn();

describe('encodeAndFormatVideos - provider formatting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedValidateVideo.mockResolvedValue({ isValid: true });
    mockedIsConfigured.mockReturnValue(false);
    const file = createMockFile();
    mockedGetFileStream.mockResolvedValue({
      file,
      content: 'AAAA',
      metadata: {
        file_id: file.file_id,
        filepath: file.filepath,
        source: file.source,
        filename: file.filename,
        type: file.type,
      },
    });
  });

  it.each([
    ['the default', {}, 300_000],
    ['the configured value', { timeouts: { fileFetchMs: 1_234 } }, 1_234],
  ])('reads the stored file under timeouts.fileFetchMs, using %s', async (_name, config, ms) => {
    await encodeAndFormatVideos(
      { config } as unknown as ServerRequest,
      [createMockFile()],
      { provider: Providers.GOOGLE },
      getStrategyFunctions,
    );
    expect(mockedGetFileStream.mock.calls[0][4]).toMatchObject({
      timeout: ms,
      timeoutErrorMessage: expect.stringContaining(`timeouts.fileFetchMs (${ms} ms)`),
    });
  });

  it('emits a Google media block for google', async () => {
    const result = await encodeAndFormatVideos(
      req,
      [createMockFile()],
      { provider: Providers.GOOGLE },
      getStrategyFunctions,
    );
    expect(result.videos).toEqual([{ type: 'media', mimeType: 'video/mp4', data: 'AAAA' }]);
  });

  it('emits an OpenAI-compatible video_url block for openrouter without configuration', async () => {
    const result = await encodeAndFormatVideos(
      req,
      [createMockFile()],
      { provider: Providers.OPENROUTER },
      getStrategyFunctions,
    );
    expect(mockedIsConfigured).not.toHaveBeenCalled();
    expect(result.videos).toEqual([
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAAA' } },
    ]);
  });

  it('names the video as sent only where the provider reads it', async () => {
    const file = createMockFile();
    const sent = async (params: { provider: Providers; endpoint?: string }) => {
      const onSentFile = jest.fn();
      await encodeAndFormatVideos(req, [file], { ...params, onSentFile }, getStrategyFunctions);
      return onSentFile.mock.calls.map(([{ file_id }]) => file_id);
    };
    expect(await sent({ provider: Providers.GOOGLE })).toEqual([file.file_id]);
    expect(await sent({ provider: Providers.OPENAI, endpoint: 'MyGateway' })).toEqual([]);
  });

  it('drops the video for a custom endpoint that is not configured for video', async () => {
    const result = await encodeAndFormatVideos(
      req,
      [createMockFile()],
      { provider: Providers.OPENAI, endpoint: 'MyGateway' },
      getStrategyFunctions,
    );
    expect(mockedIsConfigured).toHaveBeenCalledWith(
      req,
      { provider: Providers.OPENAI, endpoint: 'MyGateway' },
      'video/mp4',
    );
    expect(result.videos).toEqual([]);
    expect(result.files).toHaveLength(1);
  });

  it('emits a video_url block for a custom endpoint whose config allows video', async () => {
    mockedIsConfigured.mockReturnValue(true);
    const result = await encodeAndFormatVideos(
      req,
      [createMockFile()],
      { provider: Providers.OPENAI, endpoint: 'MyGateway' },
      getStrategyFunctions,
    );
    expect(result.videos).toEqual([
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAAA' } },
    ]);
  });

  it('never emits a block for providers without a video path, even when configured', async () => {
    mockedIsConfigured.mockReturnValue(true);
    const result = await encodeAndFormatVideos(
      req,
      [createMockFile()],
      { provider: Providers.ANTHROPIC },
      getStrategyFunctions,
    );
    expect(result.videos).toEqual([]);
  });
});

describe('encodeAndFormatVideos - agents that share the history', () => {
  const agent = (provider: Providers, endpoint: string, useResponsesApi?: boolean) => ({
    provider,
    endpoint,
    model_parameters: { model: 'model', useResponsesApi },
  });
  const gpt = agent(Providers.OPENAI, 'openAI');
  const gateway = agent(Providers.OPENAI, 'MyGateway');
  const gemini = agent(Providers.VERTEXAI, 'vertexai');
  const claude = agent(Providers.ANTHROPIC, 'anthropic');
  const responses = agent(Providers.AZURE, 'azureOpenAI', true);
  const videoUrl = { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAAA' } };
  const media = { type: 'media', mimeType: 'video/mp4', data: 'AAAA' };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedValidateVideo.mockResolvedValue({ isValid: true });
    mockedIsConfigured.mockImplementation((_req, { endpoint }) => endpoint === 'MyGateway');
    const file = createMockFile();
    mockedGetFileStream.mockResolvedValue({
      file,
      content: 'AAAA',
      metadata: {
        file_id: file.file_id,
        filepath: file.filepath,
        source: file.source,
        filename: file.filename,
        type: file.type,
      },
    });
  });

  const encode = (provider: Providers, recipients: Iterable<ReturnType<typeof agent>>) =>
    encodeAndFormatVideos(req, [createMockFile()], { provider, recipients }, getStrategyFunctions);

  it('keeps video_url when every other agent reads it, has it rewritten or left out', async () => {
    const result = await encode(Providers.OPENROUTER, [gateway, gemini, claude, responses]);
    expect(result.videos).toEqual([videoUrl]);
  });

  it("sends Gemini's part when an OpenAI-compatible agent cannot read video_url", async () => {
    const result = await encode(Providers.OPENROUTER, [gemini, gpt]);
    expect(result.videos).toEqual([media]);
  });

  it("keeps a Vertex agent's media part whoever else reads the history", async () => {
    const result = await encode(Providers.VERTEXAI, [gpt, gateway, claude, responses]);
    expect(result.videos).toEqual([media]);
  });

  it("refuses video over a Vertex reader's limit, with its reason", async () => {
    mockedValidateVideo.mockImplementation(async (_buffer, _size, provider) =>
      provider === Providers.VERTEXAI
        ? { isValid: false, error: 'Video file size (21MB) exceeds the 20MB limit' }
        : { isValid: true },
    );
    await expect(encode(Providers.OPENROUTER, [gemini])).rejects.toThrow(
      'Video validation failed: Video file size (21MB) exceeds the 20MB limit',
    );
  });
});
