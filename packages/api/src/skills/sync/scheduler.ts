import { logger } from '@librechat/data-schemas';
import type { SkillSyncConfig } from 'librechat-data-provider';
import type { GitHubSkillSyncRunner } from './github';
import { registerShutdownTask } from '~/app/shutdown';

const NODE_TIMER_MAX_MS = 2147483647;
const SKILL_SYNC_MIN_INTERVAL_MINUTES = 5;
export const SKILL_SYNC_MAX_TIMER_INTERVAL_MINUTES: number = Math.floor(NODE_TIMER_MAX_MS / 60_000);

type MaybePromise<T> = T | Promise<T>;

export type GitHubSkillSyncScheduler = {
  stop: () => Promise<void>;
};

export type GitHubSkillSyncSchedulerParams = {
  getConfig: () => MaybePromise<SkillSyncConfig | undefined>;
  runner: GitHubSkillSyncRunner;
  isShuttingDown?: () => boolean;
  registerShutdown?: typeof registerShutdownTask;
};

export type GitHubSkillSyncSchedulerHost = {
  start: (params: GitHubSkillSyncSchedulerParams) => GitHubSkillSyncScheduler;
  stop: () => Promise<void>;
};

export function createGitHubSkillSyncSchedulerHost(
  startScheduler: (
    params: GitHubSkillSyncSchedulerParams,
  ) => GitHubSkillSyncScheduler = startGitHubSkillSyncScheduler,
): GitHubSkillSyncSchedulerHost {
  let current: GitHubSkillSyncScheduler | undefined;
  let stopping: Promise<void> | undefined;

  return {
    start(params) {
      current = startScheduler(params);
      return current;
    },
    stop() {
      const active = current;
      if (active != null) {
        current = undefined;
        const next = Promise.resolve(active.stop()).finally(() => {
          if (stopping === next) {
            stopping = undefined;
          }
        });
        stopping = next;
        return next;
      }
      return stopping ?? Promise.resolve();
    },
  };
}

function normalizeIntervalMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 60;
  }
  return Math.min(
    SKILL_SYNC_MAX_TIMER_INTERVAL_MINUTES,
    Math.max(SKILL_SYNC_MIN_INTERVAL_MINUTES, Math.floor(value)),
  );
}

function getSources(config: SkillSyncConfig | undefined) {
  const sources = config?.github?.sources;
  return Array.isArray(sources) ? sources : [];
}

export function startGitHubSkillSyncScheduler(
  params: GitHubSkillSyncSchedulerParams,
): GitHubSkillSyncScheduler {
  if (params.isShuttingDown?.()) {
    return {
      stop: async () => undefined,
    };
  }

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  const isStopping = (): boolean => stopped || params.isShuttingDown?.() === true;

  const getConfig = async (): Promise<SkillSyncConfig | undefined> => {
    try {
      return await params.getConfig();
    } catch (error) {
      logger.error('[GitHubSkillSync] Failed to load scheduler config:', error);
      return undefined;
    }
  };

  const track = (work: () => Promise<void>): Promise<void> => {
    const current = work().finally(() => {
      if (active === current) {
        active = undefined;
      }
    });
    active = current;
    return current;
  };

  const scheduleNext = (config: SkillSyncConfig | undefined) => {
    if (isStopping()) {
      return;
    }
    const delayMs = normalizeIntervalMinutes(config?.github?.intervalMinutes) * 60 * 1000;
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
  };

  const runIfEnabled = async (): Promise<SkillSyncConfig | undefined> => {
    const config = await getConfig();
    if (isStopping()) {
      return undefined;
    }
    const github = config?.github;
    if (!github?.enabled || getSources(config).length === 0) {
      return config;
    }
    try {
      await params.runner.runOnce();
    } catch (error) {
      logger.error('[GitHubSkillSync] Scheduled run failed:', error);
    }
    if (isStopping()) {
      return undefined;
    }
    return getConfig();
  };

  function tick(): void {
    timer = undefined;
    if (isStopping() || active != null) {
      return;
    }
    void track(async () => {
      const config = await runIfEnabled();
      scheduleNext(config);
    });
  }

  const scheduler: GitHubSkillSyncScheduler = {
    stop: (): Promise<void> => {
      stopped = true;
      if (timer != null) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (stopping != null) {
        return stopping;
      }
      stopping = Promise.resolve(active).then(() => undefined);
      return stopping;
    },
  };

  void track(async () => {
    const config = await getConfig();
    if (isStopping()) {
      return;
    }
    if (config?.github?.enabled && config.github.runOnStartup && getSources(config).length > 0) {
      try {
        await params.runner.runOnce();
      } catch (error) {
        logger.error('[GitHubSkillSync] Scheduled startup run failed:', error);
      }
    }
    scheduleNext(config);
  });

  (params.registerShutdown ?? registerShutdownTask)(
    'github skill sync scheduler',
    () => scheduler.stop(),
    { phase: 'pre-drain' },
  );

  return scheduler;
}
