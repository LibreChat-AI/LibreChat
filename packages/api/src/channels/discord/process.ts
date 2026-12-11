import { logger } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { AgentTriggerServiceOptions } from '~/agents/triggers/service';
import { getShutdownSignal, registerShutdownTask, setupGracefulShutdown } from '~/app/shutdown';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { createStreamServices } from '~/stream/createStreamServices';

const sharedStreamsRequired =
  'External Discord workers require shared Redis generation streams. Configure USE_REDIS and USE_REDIS_STREAMS on the API and worker with the same Redis store, or use API placement.';

export function checkDiscordWorkerStreams(
  placement: DiscordChannelConfig['worker']['placement'] | undefined,
  shared: boolean,
): void {
  if (placement === 'external' && !shared) throw new Error(sharedStreamsRequired);
}

export function startDiscordApiWorker(control: {
  startWorker: () => void;
  stopWorker: () => Promise<void>;
}): void {
  registerShutdownTask('Discord workers', control.stopWorker, { priority: 100 });
  control.startWorker();
}

export async function runDiscordWorker(deps: {
  connect: () => Promise<unknown>;
  disconnect: () => Promise<void>;
  bindDispatch: (address: AgentTriggerServiceOptions['address']) => void;
  start: (role: 'worker') => void;
  stop: () => Promise<void>;
  port: number;
}): Promise<void> {
  setupGracefulShutdown();
  registerShutdownTask('Discord workers', deps.stop, { phase: 'pre-drain' });
  registerShutdownTask('Discord worker database', deps.disconnect, { priority: -100 });
  try {
    const streams = createStreamServices();
    checkDiscordWorkerStreams('external', streams.isRedis);
    await deps.connect();
    // The API owns periodic generation cleanup. This process observes and stops individual jobs.
    GenerationJobManager.configure(streams);
    registerShutdownTask('Discord generation jobs', () => GenerationJobManager.destroy());
    deps.bindDispatch({ address: '127.0.0.1', port: deps.port });
    if (!getShutdownSignal().aborted) deps.start('worker');
  } catch (error) {
    logger.error(
      error instanceof Error && error.message === sharedStreamsRequired
        ? sharedStreamsRequired
        : 'Discord worker startup failed',
    );
    process.exitCode = 1;
    await Promise.allSettled([deps.stop(), GenerationJobManager.destroy()]);
    await deps.disconnect();
    process.exit(1);
  }
}
