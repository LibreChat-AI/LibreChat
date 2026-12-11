import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { AgentTriggerServiceOptions } from '~/agents/triggers/service';
import { getShutdownSignal, registerShutdownTask, setupGracefulShutdown } from '~/app/shutdown';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { createStreamServices } from '~/stream/createStreamServices';

export async function runDiscordWorker(deps: {
  connect: () => Promise<unknown>;
  disconnect: () => Promise<void>;
  config: (options: { baseOnly: true }) => Promise<Pick<AppConfig, 'endpoints'>>;
  triggers: (
    options: AgentTriggerServiceOptions & { queuedTurnUnconfirmedAfterMinutes?: number },
  ) => Promise<void>;
  stopTriggers: () => Promise<void>;
  start: () => void;
  stop: () => Promise<void>;
  port: number;
}): Promise<void> {
  setupGracefulShutdown();
  registerShutdownTask('Discord workers', deps.stop, { phase: 'pre-drain' });
  registerShutdownTask('Discord agent triggers', deps.stopTriggers, { priority: 100 });
  registerShutdownTask('Discord worker database', deps.disconnect, { priority: -100 });
  try {
    await deps.connect();
    const settings = (await deps.config({ baseOnly: true })).endpoints?.agents;
    GenerationJobManager.configure(createStreamServices());
    GenerationJobManager.initialize();
    registerShutdownTask('Discord generation jobs', () => GenerationJobManager.destroy());
    await deps.triggers({
      address: { address: '127.0.0.1', port: deps.port },
      completionSettleMs: settings?.backgroundTasks?.completionSettleMs,
      completionResultBatchSize: settings?.backgroundTasks?.completionResultBatchSize,
      completionReceiptBatching: settings?.backgroundTasks?.completionReceiptBatching,
      deadLetterRetentionDays: settings?.eventDriven?.deadLetterRetentionDays,
      idlePolling: settings?.eventDriven?.idlePolling,
      idleCeilingMs: settings?.eventDriven?.idlePolling?.maxIntervalMs,
      queuedTurnUnconfirmedAfterMinutes: settings?.eventDriven?.queuedTurnUnconfirmedAfterMinutes,
    });
    if (!getShutdownSignal().aborted) deps.start();
  } catch {
    logger.error('Discord worker startup failed');
    process.exitCode = 1;
    await Promise.allSettled([deps.stop(), deps.stopTriggers(), GenerationJobManager.destroy()]);
    await deps.disconnect();
    process.exit(1);
  }
}
