import { logger } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { AgentTriggerServiceOptions } from '~/agents/triggers/service';
import type { StreamServices } from '~/stream/createStreamServices';
import { getShutdownSignal, registerShutdownTask, setupGracefulShutdown } from '~/app/shutdown';

const sharedStreamsRequired =
  'External Discord workers require shared Redis generation streams. Configure USE_REDIS and USE_REDIS_STREAMS on the API and worker with the same Redis store, or use API placement.';

const originRequired =
  'External Discord workers cannot derive the API address from PORT. Set AGENT_TRIGGERS_SELF_URL to the reachable API origin, or set PORT to the port the API listens on.';
const configurationErrors = new Set([sharedStreamsRequired, originRequired]);

/**
 * The port the API on this host listens on, read from `PORT` the way the API reads it. A `PORT`
 * of 0 has the API take any free port, which another process cannot know.
 */
function apiPort(port: string | undefined, selfUrl: string | undefined): number {
  const value = Number(port);
  if (Number.isNaN(value)) return 3080;
  if (value === 0 && !selfUrl) throw new Error(originRequired);
  return value;
}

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
  registerShutdownTask('Discord workers', control.stopWorker, { phase: 'pre-drain' });
  if (!getShutdownSignal().aborted) {
    control.startWorker();
  }
}

export async function runDiscordWorker(deps: {
  streams: () => StreamServices;
  jobs: Pick<GenerationJobManagerClass, 'configure' | 'destroy'>;
  connect: () => Promise<unknown>;
  disconnect: () => Promise<void>;
  bindDispatch: (address: AgentTriggerServiceOptions['address']) => void;
  start: (role: 'worker') => void;
  stop: () => Promise<void>;
  /** `PORT` as the API is given it. */
  port: string | undefined;
  /** `AGENT_TRIGGERS_SELF_URL`, which dispatches use instead of the port when it is set. */
  selfUrl: string | undefined;
}): Promise<void> {
  setupGracefulShutdown();
  registerShutdownTask('Discord workers', deps.stop, { phase: 'pre-drain' });
  registerShutdownTask('Discord worker database', deps.disconnect, { priority: -100 });
  try {
    const streams = deps.streams();
    checkDiscordWorkerStreams('external', streams.isRedis);
    const port = apiPort(deps.port, deps.selfUrl);
    // The API owns periodic generation cleanup. This process observes and stops individual jobs.
    deps.jobs.configure(streams);
    await deps.connect();
    registerShutdownTask('Discord generation jobs', () => deps.jobs.destroy());
    deps.bindDispatch({ address: '127.0.0.1', port });
    if (!getShutdownSignal().aborted) deps.start('worker');
  } catch (error) {
    logger.error(
      error instanceof Error && configurationErrors.has(error.message)
        ? error.message
        : 'Discord worker startup failed',
    );
    process.exitCode = 1;
    await Promise.allSettled([deps.stop(), deps.jobs.destroy()]);
    await deps.disconnect();
    process.exit(1);
  }
}
