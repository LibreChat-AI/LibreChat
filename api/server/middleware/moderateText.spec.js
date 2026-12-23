const {
  isTextFlagged,
  getBoundedAskUserAnswerValues,
  serializeAskUserAnswerVariants,
} = require('@librechat/api');

jest.mock('winston-daily-rotate-file', () => jest.fn());
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isModerationEnabled: () => true,
  isTextFlagged: jest.fn(),
  getReferencedQuotes: () => undefined,
  mergeQuotedText: jest.fn(),
  getBoundedAskUserAnswerValues: jest.fn(() => []),
  serializeAskUserAnswerVariants: jest.fn(() => []),
}));
jest.mock('./denyRequest', () => jest.fn());

const { AxiosError } = require('axios');
const { logger } = require('@librechat/data-schemas');
const denyRequest = require('./denyRequest');
const moderateText = require('./moderateText');

describe('moderateText', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not submit oversized answer batches to moderation', async () => {
    const answers = { environment: 'x'.repeat(16_001), credentials: 'safe' };
    const next = jest.fn();

    await moderateText({ body: { answers } }, {}, next);

    expect(getBoundedAskUserAnswerValues).toHaveBeenCalledWith(answers);
    expect(serializeAskUserAnswerVariants).toHaveBeenCalledWith(answers);
    expect(isTextFlagged).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('checks the typed text with the request config', async () => {
    isTextFlagged.mockResolvedValue(false);
    const config = { timeouts: { moderationMs: 2_500 } };
    const next = jest.fn();

    await moderateText({ body: { text: 'hello' }, config }, {}, next);

    expect(isTextFlagged).toHaveBeenCalledWith({ texts: ['hello'], env: process.env, config });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['flagged text', () => isTextFlagged.mockResolvedValue(true), { type: 'moderation' }],
    [
      'text it could not check',
      () => isTextFlagged.mockRejectedValue(new Error('timeout')),
      'error in moderation check',
    ],
  ])('denies %s', async (_name, answer, message) => {
    answer();
    const req = { body: { text: 'hello' } };
    const next = jest.fn();

    await moderateText(req, {}, next);

    expect(denyRequest).toHaveBeenCalledWith(req, {}, message);
    expect(next).not.toHaveBeenCalled();
  });

  it('logs why a check failed without what the service answered or the user wrote', async () => {
    const text = 'a private sentence';
    const config = { data: JSON.stringify({ input: text }), headers: {} };
    const response = {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'x-request-id': 'service-header' },
      config,
      data: { error: { message: `service-answer about "${text}"` } },
    };
    isTextFlagged.mockRejectedValue(
      new AxiosError(
        'Request failed with status code 429',
        'ERR_BAD_REQUEST',
        config,
        {},
        response,
      ),
    );
    const logged = ['error', 'warn', 'info', 'debug'].map((level) =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );

    await moderateText({ body: { text } }, {}, jest.fn());

    const lines = JSON.stringify(logged.flatMap((spy) => spy.mock.calls));
    logged.forEach((spy) => spy.mockRestore());
    expect(lines).toContain('Request failed with status code 429');
    expect(lines).toContain('"status":429');
    expect(lines).not.toContain('service-');
    expect(lines).not.toContain(text);
  });
});
