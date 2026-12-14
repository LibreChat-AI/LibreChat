import { checkDiscordWorkerStreams } from './process';

it('requires shared generation state for external Discord placement and accepts Mongo-only API placement', () => {
  expect(() => checkDiscordWorkerStreams('external', false)).toThrow(
    'shared Redis generation streams',
  );
  expect(() => checkDiscordWorkerStreams('external', true)).not.toThrow();
  expect(() => checkDiscordWorkerStreams('api', false)).not.toThrow();
  expect(() => checkDiscordWorkerStreams('legacy', false)).not.toThrow();
});
