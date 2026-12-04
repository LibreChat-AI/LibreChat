/**
 * Tests for the WaveSpeed image generation tool — verifies the submit + poll
 * flow against the WaveSpeed prediction API and that agent mode returns a
 * ToolMessage with base64 in artifact.content rather than serialized into
 * content (mirrors the FluxAPI coverage in imageTools-agent.spec.js).
 */

import axios from 'axios';
import { ContentTypes, RetentionMode } from 'librechat-data-provider';
import { ToolMessage } from '@librechat/agents/langchain/messages';

import type { TFile } from 'librechat-data-provider';
import type { ProcessFileURL } from './wavespeed';

import { WaveSpeedAPI } from './wavespeed';

jest.mock('axios');
jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));

const mockedAxios = jest.mocked(axios);
let mockedFetch: jest.SpiedFunction<typeof fetch>;

const FAKE_BASE64 = 'aGVsbG8=';

type ToolCall = {
  id: string;
  name: string;
  args: Record<string, string>;
  type: 'tool_call';
};

const makeToolCall = (name: string, args: Record<string, string>): ToolCall => ({
  id: 'call_test_123',
  name,
  args,
  type: 'tool_call',
});

type ImageContent = Array<{ type: string; image_url: { url: string } }>;

const artifactContentOf = (message: ToolMessage): ImageContent =>
  (message.artifact as { content: ImageContent })?.content;

const contentStringOf = (message: ToolMessage): string =>
  typeof message.content === 'string' ? message.content : JSON.stringify(message.content);

describe('WaveSpeedAPI', () => {
  const ENV_KEYS = ['WAVESPEED_API_KEY', 'WAVESPEED_API_BASE_URL', 'PROXY'];
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env.WAVESPEED_API_KEY = 'test-wavespeed-key';
    delete process.env.WAVESPEED_API_BASE_URL;
    delete process.env.PROXY;

    mockedAxios.post.mockResolvedValue({ data: { code: 200, data: { id: 'prediction-123' } } });
    mockedAxios.get.mockResolvedValue({
      data: {
        code: 200,
        data: {
          id: 'prediction-123',
          status: 'completed',
          outputs: ['https://example.com/image.png'],
        },
      },
    });
    mockedFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(Buffer.from(FAKE_BASE64, 'base64'), {
          headers: { 'content-type': 'image/png' },
        }),
      ),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    savedEnv = {};
  });

  it('throws when WAVESPEED_API_KEY is missing and override is not set', () => {
    delete process.env.WAVESPEED_API_KEY;
    expect(() => new WaveSpeedAPI()).toThrow('Missing WAVESPEED_API_KEY environment variable.');
  });

  it('sets responseFormat to content_and_artifact when isAgent is true', () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    expect(wavespeed.responseFormat).toBe('content_and_artifact');
  });

  it('does not set responseFormat when isAgent is false', () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: false, processFileURL: jest.fn() });
    expect(wavespeed.responseFormat).not.toBe('content_and_artifact');
  });

  it('keeps tenant context without retaining the request object', () => {
    const req = {
      user: { id: 'user-1', tenantId: 'tenant-a' },
      body: { conversationId: 'convo-1', isTemporary: true },
      config: { interfaceConfig: { retentionMode: RetentionMode.ALL } },
    };
    const wavespeed = new WaveSpeedAPI({ isAgent: false, processFileURL: jest.fn(), req });

    expect(wavespeed.tenantId).toBe('tenant-a');
    expect('req' in wavespeed).toBe(false);
    expect(wavespeed.retentionRequest).toEqual({
      user: { id: 'user-1', tenantId: 'tenant-a' },
      body: { conversationId: 'convo-1', isTemporary: true },
      config: { interfaceConfig: { retentionMode: RetentionMode.ALL } },
    });
  });

  it('submits to the default model with a Bearer token and polls the prediction result', async () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    await invokePromise;

    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://api.wavespeed.ai/api/v3/bytedance/seedream-v5.0-pro',
      { prompt: 'a box' },
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-wavespeed-key' }),
      }),
    );
    expect(mockedAxios.get).toHaveBeenCalledWith(
      'https://api.wavespeed.ai/api/v3/predictions/prediction-123/result',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-wavespeed-key' }),
      }),
    );
  });

  it('submits to a custom model and forwards the size parameter', async () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(
      makeToolCall('wavespeed', {
        prompt: 'a box',
        model: 'wavespeed-ai/flux-dev',
        size: '1024*1024',
      }),
    );
    await jest.runAllTimersAsync();
    await invokePromise;

    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://api.wavespeed.ai/api/v3/wavespeed-ai/flux-dev',
      { prompt: 'a box', size: '1024*1024' },
      expect.anything(),
    );
  });

  it('keeps polling while the prediction is in progress', async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: { code: 200, data: { status: 'created' } } })
      .mockResolvedValueOnce({ data: { code: 200, data: { status: 'processing' } } })
      .mockResolvedValueOnce({
        data: {
          code: 200,
          data: { status: 'completed', outputs: ['https://example.com/image.png'] },
        },
      });

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = (await invokePromise) as ToolMessage;

    expect(mockedAxios.get).toHaveBeenCalledTimes(3);
    expect(result).toBeInstanceOf(ToolMessage);
    expect(artifactContentOf(result)?.[0].type).toBe(ContentTypes.IMAGE_URL);
  });

  it('invoke() returns ToolMessage with base64 in artifact, not serialized in content', async () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = (await invokePromise) as ToolMessage;

    expect(result).toBeInstanceOf(ToolMessage);
    expect(contentStringOf(result)).not.toContain(FAKE_BASE64);

    expect(result.artifact).toBeDefined();
    const artifactContent = artifactContentOf(result);
    expect(Array.isArray(artifactContent)).toBe(true);
    expect(artifactContent[0].type).toBe(ContentTypes.IMAGE_URL);
    expect(artifactContent[0].image_url.url).toContain('base64');
  });

  it('passes minimal retention context when saving generated images', async () => {
    const processFileURL = jest
      .fn<ReturnType<ProcessFileURL>, Parameters<ProcessFileURL>>()
      .mockResolvedValue({ filepath: '/images/generated.png' } as TFile);
    const req = {
      user: { id: 'user-1', tenantId: 'tenant-a' },
      body: { conversationId: 'convo-1', isTemporary: true },
      config: { interfaceConfig: { retentionMode: RetentionMode.ALL } },
    };
    const wavespeed = new WaveSpeedAPI({
      isAgent: false,
      processFileURL,
      req,
      userId: 'user-1',
      fileStrategy: 'local',
    });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    await invokePromise;

    expect(processFileURL).toHaveBeenCalledWith(
      expect.objectContaining({
        URL: 'https://example.com/image.png',
        req: {
          user: { id: 'user-1', tenantId: 'tenant-a' },
          body: { conversationId: 'convo-1', isTemporary: true },
          config: { interfaceConfig: { retentionMode: RetentionMode.ALL } },
        },
      }),
    );
  });

  it('rejects a model id that could escape the request path', async () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    await expect(
      wavespeed.invoke(
        makeToolCall('wavespeed', { prompt: 'a box', model: '../../predictions/other/result' }),
      ),
    ).rejects.toThrow('Invalid model id');
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('rejects a size that is not width*height', async () => {
    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    await expect(
      wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box', size: 'huge' })),
    ).rejects.toThrow('Invalid size');
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('keeps polling a long-running task far past 600 polls until it completes', async () => {
    const processing = { data: { data: { status: 'processing' } } };
    const done = {
      data: { data: { status: 'completed', outputs: ['https://example.com/image.png'] } },
    };
    for (let i = 0; i < 1500; i++) {
      mockedAxios.get.mockResolvedValueOnce(processing);
    }
    mockedAxios.get.mockResolvedValueOnce(done);

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = (await invokePromise) as ToolMessage;

    expect(mockedAxios.get).toHaveBeenCalledTimes(1501);
    expect(artifactContentOf(result)?.[0].type).toBe(ContentTypes.IMAGE_URL);
  });

  it('stops polling when the run is aborted', async () => {
    mockedAxios.get.mockResolvedValue({ data: { data: { status: 'processing' } } });
    const controller = new AbortController();

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }), {
      signal: controller.signal,
    });
    invokePromise.catch(() => undefined);
    await jest.advanceTimersByTimeAsync(5000);
    controller.abort();
    await jest.advanceTimersByTimeAsync(5000);
    const callsAtAbort = mockedAxios.get.mock.calls.length;
    await jest.advanceTimersByTimeAsync(60_000);

    expect(mockedAxios.get.mock.calls.length).toBe(callsAtAbort);
    expect(callsAtAbort).toBeGreaterThan(0);
  });

  it('does not encode a failed image download as an image artifact', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(
        new Response('<Error/>', { status: 403, headers: { 'content-type': 'application/xml' } }),
      ),
    );

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = await invokePromise;

    const serialized = JSON.stringify(result);
    expect(serialized).toContain('Failed to download');
    expect(serialized).not.toContain('data:application/xml;base64');
  });

  it('does not buffer an image larger than the download limit', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(
        new Response('x', {
          headers: { 'content-type': 'image/png', 'content-length': String(100 * 1024 * 1024) },
        }),
      ),
    );

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const serialized = JSON.stringify(await invokePromise);

    expect(serialized).toContain('Failed to download');
    expect(serialized).not.toContain('data:image/png;base64');
  });

  it('invoke() returns ToolMessage with error string in content when task submission fails', async () => {
    mockedAxios.post.mockRejectedValue(new Error('Network error'));

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = (await invokePromise) as ToolMessage;

    expect(result).toBeInstanceOf(ToolMessage);
    expect(contentStringOf(result)).toContain('Submission outcome unknown');
    expect(result.artifact).toBeDefined();
  });

  it('invoke() returns ToolMessage with error string in content when the prediction fails', async () => {
    mockedAxios.get.mockResolvedValue({
      data: { code: 200, data: { status: 'failed', error: 'NSFW content detected' } },
    });

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = (await invokePromise) as ToolMessage;

    expect(result).toBeInstanceOf(ToolMessage);
    expect(contentStringOf(result)).toContain('failed');
    expect(contentStringOf(result)).toContain('NSFW content detected');
  });

  it('invoke() returns ToolMessage with error string when the prediction completes without outputs', async () => {
    mockedAxios.get.mockResolvedValue({
      data: { code: 200, data: { status: 'completed', outputs: [] } },
    });

    const wavespeed = new WaveSpeedAPI({ isAgent: true });
    const invokePromise = wavespeed.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
    await jest.runAllTimersAsync();
    const result = (await invokePromise) as ToolMessage;

    expect(result).toBeInstanceOf(ToolMessage);
    expect(contentStringOf(result)).toContain('No image data received');
  });

  describe('transient error handling', () => {
    const httpError = (status: number) =>
      Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { message: 'x' } } });
    const done = {
      data: {
        code: 200,
        data: { status: 'completed', outputs: ['https://example.com/image.png'] },
      },
    };
    const run = async (tool: WaveSpeedAPI) => {
      const p = tool.invoke(makeToolCall('wavespeed', { prompt: 'a box' }));
      await jest.runAllTimersAsync();
      return (await p) as ToolMessage;
    };

    it('retries the poll through 502, 502, then succeeds', async () => {
      mockedAxios.get
        .mockRejectedValueOnce(httpError(502))
        .mockRejectedValueOnce(httpError(502))
        .mockResolvedValueOnce(done);
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(mockedAxios.get).toHaveBeenCalledTimes(3);
      expect(artifactContentOf(result)?.[0].type).toBe(ContentTypes.IMAGE_URL);
    });

    it('retries the poll on network resets', async () => {
      mockedAxios.get
        .mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
        .mockResolvedValueOnce(done);
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(mockedAxios.get).toHaveBeenCalledTimes(2);
      expect(artifactContentOf(result)?.[0].type).toBe(ContentTypes.IMAGE_URL);
    });

    it('persistent 502 on poll fails with the task id and says it may still be running', async () => {
      mockedAxios.get.mockRejectedValue(httpError(502));
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(mockedAxios.get).toHaveBeenCalledTimes(6);
      const text = contentStringOf(result);
      expect(text).toContain('prediction-123');
      expect(text).toContain('may still be running');
      expect(text).toContain('Do NOT resubmit');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('does not retry a 401 on poll, and still reports the task id', async () => {
      mockedAxios.get.mockRejectedValue(httpError(401));
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      expect(contentStringOf(result)).toContain('prediction-123');
    });

    it('never retries the submit and reports an unknown outcome on 502', async () => {
      mockedAxios.post.mockRejectedValue(httpError(502));
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(mockedAxios.get).not.toHaveBeenCalled();
      const text = contentStringOf(result);
      expect(text).toContain('Submission outcome unknown');
      expect(text).toContain('may already exist');
      expect(text).toContain('do NOT retry automatically'.replace('do', 'Do'));
    });

    it('reports an unknown outcome when the submit gets no response', async () => {
      mockedAxios.post.mockRejectedValue(
        Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }),
      );
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(contentStringOf(result)).toContain('Submission outcome unknown');
    });

    it('treats a 400 submit rejection as definitive', async () => {
      mockedAxios.post.mockRejectedValue(httpError(400));
      const result = await run(new WaveSpeedAPI({ isAgent: true }));
      expect(contentStringOf(result)).not.toContain('Submission outcome unknown');
      expect(contentStringOf(result)).toContain('no task was created');
    });

    it('sets a 60s timeout on submit and 30s on poll', async () => {
      await run(new WaveSpeedAPI({ isAgent: true }));
      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        expect.objectContaining({ timeout: 60000 }),
      );
      expect(mockedAxios.get).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeout: 30000 }),
      );
    });

    it.each(['cancelled', 'timeout', 'deleted'])(
      'treats %s as terminal with the task id',
      async (status) => {
        mockedAxios.get.mockResolvedValue({ data: { data: { status } } });
        const result = await run(new WaveSpeedAPI({ isAgent: true }));
        expect(mockedAxios.get).toHaveBeenCalledTimes(1);
        expect(contentStringOf(result)).toContain(status);
        expect(contentStringOf(result)).toContain('prediction-123');
      },
    );
  });
});
