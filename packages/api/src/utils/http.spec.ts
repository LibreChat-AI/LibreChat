import { logger } from '@librechat/data-schemas';
import { normalizeHttpError, sendSafeError } from './http';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

class DomainBusyError extends Error {
  readonly statusCode = 503;

  constructor(message = 'Service is temporarily busy') {
    super(message);
    this.name = 'DomainBusyError';
  }
}

class DomainNoticeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DomainNoticeError';
  }
}

function createRes(overrides: { headersSent?: boolean; destroyed?: boolean } = {}) {
  const res = {
    headersSent: overrides.headersSent ?? false,
    destroyed: overrides.destroyed ?? false,
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

describe('sendSafeError', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs redacted error text and hides unexpected internal messages', () => {
    const res = createRes();
    const cause = new Error(
      'connect failed for https://user:secret@db.internal/app?token=abc with Bearer tok_123',
    );

    sendSafeError(res, cause, 'Failed to save item', { log: '[items]' });

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ message: 'Failed to save item' });
    expect(logger.error).toHaveBeenCalledTimes(1);
    const logged = (logger.error as jest.Mock).mock.calls[0][0] as string;
    expect(logged).toContain('[items]:');
    expect(logged).toContain('https://db.internal/[redacted]');
    expect(logged).not.toContain('secret');
    expect(logged).not.toContain('tok_123');
    expect((logger.error as jest.Mock).mock.calls[0]).toHaveLength(1);
  });

  it('supports custom status and error response field', () => {
    const res = createRes();

    sendSafeError(res, new Error('ECONNREFUSED 10.0.0.5:27017'), 'Error in request', {
      status: 400,
      field: 'error',
      log: '[/files]',
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Error in request' });
  });

  it('handles non-Error thrown values safely', () => {
    for (const thrown of [null, undefined, 'raw stack string', { message: 'internal detail' }]) {
      const res = createRes();
      sendSafeError(res, thrown, 'Something went wrong', { log: '[route]' });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Something went wrong' });
    }
  });

  it('preserves a known error message and status from error metadata or explicit rule', () => {
    const resFromMeta = createRes();
    sendSafeError(resFromMeta, new DomainBusyError(), 'Fallback', {
      log: '[mcp]',
      known: [{ match: DomainBusyError }],
    });
    expect(resFromMeta.status).toHaveBeenCalledWith(503);
    expect(resFromMeta.json).toHaveBeenCalledWith({ message: 'Service is temporarily busy' });

    const resFromRule = createRes();
    sendSafeError(resFromRule, new DomainNoticeError('Known notice'), 'Fallback', {
      log: '[mcp]',
      known: [{ match: DomainNoticeError, status: 409 }],
    });
    expect(resFromRule.status).toHaveBeenCalledWith(409);
    expect(resFromRule.json).toHaveBeenCalledWith({ message: 'Known notice' });
  });

  it('falls back to the fixed sentence if a known error has an empty message', () => {
    const res = createRes();
    sendSafeError(res, new DomainNoticeError('   '), 'Fallback sentence', {
      log: '[mcp]',
      known: [{ match: DomainNoticeError, status: 409 }],
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ message: 'Fallback sentence' });
  });

  it('logs but skips writing when headers are already sent or the response is destroyed', () => {
    for (const flags of [{ headersSent: true }, { destroyed: true }]) {
      jest.clearAllMocks();
      const res = createRes(flags);
      const returned = sendSafeError(res, new Error('late failure'), 'Fallback', {
        log: '[stream]',
      });
      expect(returned).toBeUndefined();
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
    }
  });
});

describe('normalizeHttpError', () => {
  it('hides raw Error messages while preserving valid HTTP status codes', () => {
    const err = Object.assign(new Error('Failed to update plugin auth: ECONNREFUSED'), {
      status: 503,
    });
    expect(normalizeHttpError(err, 400, 'Failed to update plugin authentication')).toEqual({
      status: 503,
      message: 'Failed to update plugin authentication',
    });
  });

  it('ignores out-of-range status values and falls back cleanly', () => {
    const err = Object.assign(new Error('raw db wording'), { status: 999 });
    expect(normalizeHttpError(err)).toEqual({
      status: 400,
      message: 'An error occurred.',
    });
  });

  it('preserves status and message on plain descriptor objects', () => {
    expect(
      normalizeHttpError({
        status: 503,
        message: 'OAuth credential cleanup is temporarily unavailable',
      }),
    ).toEqual({
      status: 503,
      message: 'OAuth credential cleanup is temporarily unavailable',
    });
  });
});
