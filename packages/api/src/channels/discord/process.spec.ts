import { checkDiscordWorkerStreams, startDiscordApiWorker } from './process';
import { registerShutdownTask } from '~/app/shutdown';

jest.mock('~/app/shutdown', () => ({
  ...jest.requireActual('~/app/shutdown'),
  registerShutdownTask: jest.fn(),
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
