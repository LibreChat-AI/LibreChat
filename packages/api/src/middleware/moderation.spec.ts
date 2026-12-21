import { logger } from '@librechat/data-schemas';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import { isModerationEnabled, isTextFlagged, logModerationFailure } from './moderation';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { ...actual, __esModule: true, default: { ...actual, post: jest.fn() } };
});

const post = jest.mocked(axios.post);
const env = { OPENAI_MODERATION: 'true', OPENAI_MODERATION_API_KEY: 'moderation-key' };
const verdicts = (...flagged: boolean[]) => ({
  data: { results: flagged.map((value) => ({ flagged: value })) },
});

describe('isModerationEnabled', () => {
  it.each([
    ['true', true],
    ['false', false],
    [undefined, false],
  ])('reads OPENAI_MODERATION=%s as %s', (value, expected) => {
    expect(isModerationEnabled({ OPENAI_MODERATION: value })).toBe(expected);
  });
});

describe('isTextFlagged', () => {
  beforeEach(() => {
    post.mockReset();
  });

  it('sends one text as a string, within the configured timeout', async () => {
    post.mockResolvedValue(verdicts(false));

    await expect(
      isTextFlagged({ texts: ['hello'], env, config: { timeouts: { moderationMs: 2_500 } } }),
    ).resolves.toBe(false);

    expect(post).toHaveBeenCalledWith(
      'https://api.openai.com/v1/moderations',
      { input: 'hello' },
      expect.objectContaining({
        timeout: 2_500,
        headers: expect.objectContaining({ Authorization: 'Bearer moderation-key' }),
      }),
    );
  });

  it('sends several texts as a list to the configured address, and reports any flag', async () => {
    post.mockResolvedValue(verdicts(false, true));
    const proxy = 'https://moderation.example/check';

    await expect(
      isTextFlagged({
        texts: ['one', 'two'],
        env: { ...env, OPENAI_MODERATION_REVERSE_PROXY: proxy },
      }),
    ).resolves.toBe(true);

    expect(post).toHaveBeenCalledWith(proxy, { input: ['one', 'two'] }, expect.anything());
  });

  it('throws when the service gives no verdict', async () => {
    post.mockRejectedValue(new Error('timeout'));
    await expect(isTextFlagged({ texts: ['hello'], env })).rejects.toThrow('timeout');
  });
});

describe('logModerationFailure', () => {
  const text = 'a private sentence';
  const config = {
    headers: new AxiosHeaders({ Authorization: 'Bearer moderation-key' }),
    data: JSON.stringify({ input: text }),
  };
  const log = (error: unknown) => {
    const spy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    logModerationFailure(error);
    const { calls } = spy.mock;
    spy.mockRestore();
    return calls;
  };

  it('logs the status and the message, not the answer, its headers or the request', () => {
    const error = new AxiosError('Request failed with status code 429', 'ERR', config, undefined, {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'x-request-id': 'service-header' },
      config,
      data: { error: { message: `service-answer about "${text}"` } },
    });

    expect(log(error)).toEqual([
      ['Error in moderateText: Request failed with status code 429', { status: 429 }],
    ]);
  });

  it('names the setting when the check ran out of time', () => {
    const timeoutErrorMessage = 'Exceeded timeouts.moderationMs (5 ms)';
    const signal = AbortSignal.abort(new DOMException('', 'TimeoutError'));
    const error = new AxiosError('canceled', 'ERR_CANCELED', {
      ...config,
      timeoutErrorMessage,
      signal,
    });

    expect(log(error)).toEqual([
      [`Error in moderateText: ${timeoutErrorMessage}`, { status: undefined }],
    ]);
  });

  it('copes with something that is not an error', () => {
    expect(log(undefined)).toEqual([
      ['Error in moderateText: Unknown error', { status: undefined }],
    ]);
  });
});
