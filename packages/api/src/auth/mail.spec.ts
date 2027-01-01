import { logger } from '@librechat/data-schemas';
import { createVerificationResend, VERIFICATION_REQUEST_MESSAGE } from './resend';
import { createMailWork } from './mail';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

function start(finishMs?: number) {
  const onShutdown = jest.fn();
  const mails = createMailWork(onShutdown, finishMs);
  const finish: () => Promise<void> = onShutdown.mock.calls[0][1];
  return { mails, finish };
}

beforeEach(() => jest.clearAllMocks());

describe('createMailWork', () => {
  it('gives the same answer after the same time, whatever the work does', async () => {
    const { mails } = start();
    const failure = new Error('refused someone@example.com');
    const works: Array<() => Promise<unknown>> = [
      async () => undefined,
      () => new Promise((resolve) => setTimeout(resolve, 2000)),
      () => Promise.reject(failure),
      () => {
        throw failure;
      },
    ];
    const answers = await Promise.all(
      works.map(async (work) => {
        const begun = performance.now();
        const answer = await mails.answer('sent', work, 'Not sent:');
        return { answer, ms: performance.now() - begun };
      }),
    );

    for (const { answer, ms } of answers) {
      expect(answer).toBe('sent');
      expect(ms).toBeGreaterThan(990);
      expect(ms).toBeLessThan(1400);
    }
    expect(jest.mocked(logger.error).mock.calls).toEqual([
      ['Not sent:', { type: 'Error' }],
      ['Not sent:', { type: 'Error' }],
    ]);
  });

  it('lets a shutdown wait for the mails that are still being sent', async () => {
    const { mails, finish } = start();
    const sent: string[] = [];
    const send = (name: string, ms: number) =>
      mails.run(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        sent.push(name);
      });
    send('first', 50);
    send('second', 150);
    mails.run(() => Promise.reject(new Error('refused'))).catch(() => undefined);

    await finish();

    expect(sent).toEqual(['first', 'second']);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not hold a shutdown up for a mail that never ends', async () => {
    const { mails, finish } = start(50);
    void mails.run(() => new Promise(() => undefined));

    await finish();

    expect(logger.warn).toHaveBeenCalledWith('[mail] 1 not sent before the shutdown');
  });

  it('has nothing to wait for without mails', async () => {
    await expect(start().finish()).resolves.toBeUndefined();
  });
});

describe('createVerificationResend', () => {
  it.each([
    ['an address without an account', { body: { email: 'nobody@example.com' } }],
    ['no address', { body: {} }],
    ['no body', {}],
  ])('gives the general answer to %s', async (_name, req) => {
    const send = jest.fn();
    const deleteTokens = jest.fn();
    const find = jest.fn().mockResolvedValue(null);
    const resend = createVerificationResend({ ...start(), find, deleteTokens, send });

    expect(await resend(req)).toEqual({ status: 200, message: VERIFICATION_REQUEST_MESSAGE });
    expect(send).not.toHaveBeenCalled();
    expect(deleteTokens).not.toHaveBeenCalled();
  });
});
