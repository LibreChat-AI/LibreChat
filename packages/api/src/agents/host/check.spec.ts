import express from 'express';
import { createServer } from 'node:http';
import { logger } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { SubmissionChecker } from '../hooks/submission';
import { createSubmissionAsker, createSubmissionRouter, SUBMISSION_PATH } from './check';

const token = 'service-token-'.repeat(4);
const message = { prompt: 'hello', sessionId: 'chat-1', userId: 'user-1', canAsk: true };
const checker = jest.fn<ReturnType<SubmissionChecker>, Parameters<SubmissionChecker>>();

let server: Server;
let ask: SubmissionChecker;
let seen: string | undefined;

beforeEach(async () => {
  checker.mockReset();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    seen = req.headers.authorization;
    next();
  });
  app.use(createSubmissionRouter(checker));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  ask = createSubmissionAsker({ host: { url: `http://127.0.0.1:${port}`, token } } as Parameters<
    typeof createSubmissionAsker
  >[0]);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await new Promise((resolve) => server.close(resolve));
});

describe('a message checked by the agent host', () => {
  it.each([
    { ok: true, context: [{ plugin: 'a', text: 'note' }] },
    { ok: false, code: 'prompt_refused', plugin: 'a', reason: 'no' },
    { ok: false, code: 'prompt_check_failed', plugin: 'a', canSend: true, slow: true },
  ] as const)('brings back the verdict %j', async (verdict) => {
    checker.mockResolvedValue({ ...verdict } as Awaited<ReturnType<SubmissionChecker>>);
    await expect(ask(message, AbortSignal.timeout(5_000))).resolves.toEqual(verdict);
    expect(checker.mock.calls[0][0]).toEqual(message);
    expect(seen).toBe(`Bearer ${token}`);
  });

  it('rejects when the check breaks, and says nothing of the message', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation();
    checker.mockRejectedValue(new Error('hello leaked'));
    await expect(ask(message, AbortSignal.timeout(5_000))).rejects.toThrow('status 500');
    expect(JSON.stringify(error.mock.calls)).not.toContain('hello');
  });

  it('ends the check when the web process stops waiting', async () => {
    const ended = new Promise<void>((resolve) => {
      checker.mockImplementation(
        (_, signal) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => {
              resolve();
              reject(signal.reason);
            }),
          ),
      );
    });
    jest.spyOn(logger, 'error').mockImplementation();
    await expect(ask(message, AbortSignal.timeout(100))).rejects.toThrow();
    await ended;
  });

  it('takes nothing but the text and the ids', async () => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${SUBMISSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...message, original: 'sealed' }),
    });
    expect(response.status).toBe(400);
    expect(checker).not.toHaveBeenCalled();
  });
});
