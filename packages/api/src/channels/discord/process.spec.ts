import { logger } from '@librechat/data-schemas';
import {
  registerShutdownTask,
  runGracefulShutdown,
  __resetShutdownStateForTests,
} from '~/app/shutdown';
import { checkDiscordWorkerStreams, runDiscordWorker, startDiscordApiWorker } from './process';
import { createStreamServices } from '~/stream/createStreamServices';

jest.mock('~/app/shutdown', () => ({
  ...jest.requireActual('~/app/shutdown'),
  registerShutdownTask: jest.fn(),
  setupGracefulShutdown: jest.fn(),
}));

it('requires shared generation state for external Discord placement and accepts Mongo-only API placement', () => {
  expect(() => checkDiscordWorkerStreams('external', false)).toThrow(
    'shared Redis generation streams',
  );
  expect(() => checkDiscordWorkerStreams('external', true)).not.toThrow();
  expect(() => checkDiscordWorkerStreams('api', false)).not.toThrow();
  expect(() => checkDiscordWorkerStreams('legacy', false)).not.toThrow();
});

it('stops the in-API worker before the HTTP listener drains, while its dispatches can still land', () => {
  const stopWorker = jest.fn(async () => undefined);
  startDiscordApiWorker({ startWorker: jest.fn(), stopWorker });
  expect(registerShutdownTask).toHaveBeenCalledWith('Discord workers', stopWorker, {
    phase: 'pre-drain',
  });
});

it('does not start the in-API worker once graceful shutdown has already begun', async () => {
  try {
    await runGracefulShutdown();
    const startWorker = jest.fn();
    const stopWorker = jest.fn(async () => undefined);
    startDiscordApiWorker({ startWorker, stopWorker });
    expect(startWorker).not.toHaveBeenCalled();
  } finally {
    __resetShutdownStateForTests();
  }
});

describe('the address an external worker dispatches to', () => {
  const run = async (port: string | undefined, selfUrl?: string) => {
    const exit = jest.spyOn(process, 'exit').mockImplementation();
    const error = jest.spyOn(logger, 'error').mockImplementation();
    const deps = {
      streams: () => ({ ...createStreamServices({ useRedis: false }), isRedis: true }),
      jobs: { configure: jest.fn(), destroy: jest.fn(async () => undefined) },
      connect: jest.fn(async () => undefined),
      disconnect: jest.fn(async () => undefined),
      bindDispatch: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(async () => undefined),
    };
    const code = process.exitCode;
    try {
      await runDiscordWorker({ ...deps, port, selfUrl });
      return { ...deps, exits: exit.mock.calls, errors: error.mock.calls };
    } finally {
      process.exitCode = code;
      exit.mockRestore();
      error.mockRestore();
    }
  };

  it.each(['0', ''])('refuses to start when PORT is %j and no origin is set', async (port) => {
    const worker = await run(port);
    expect(worker.start).not.toHaveBeenCalled();
    expect(worker.connect).not.toHaveBeenCalled();
    expect(worker.exits).toEqual([[1]]);
    expect(worker.errors).toEqual([[expect.stringContaining('AGENT_TRIGGERS_SELF_URL')]]);
  });

  it.each([
    ['the API default', undefined, undefined, 3080],
    ['the API default for a value that is no number', 'tcp', undefined, 3080],
    ['the configured port', '4000', undefined, 4000],
    ['an explicit origin whatever the port', '0', 'http://api:3080', 0],
  ])('starts with %s', async (_name, port, selfUrl, bound) => {
    const worker = await run(port, selfUrl);
    expect(worker.bindDispatch).toHaveBeenCalledWith({ address: '127.0.0.1', port: bound });
    expect(worker.start).toHaveBeenCalledWith('worker');
    expect(worker.exits).toEqual([]);
  });
});
