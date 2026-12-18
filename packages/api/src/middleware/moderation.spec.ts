import axios from 'axios';
import { isModerationEnabled, isTextFlagged } from './moderation';

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));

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
