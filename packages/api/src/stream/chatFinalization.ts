import { DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS } from 'librechat-data-provider';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { GenerationJobManagerClass, TerminalJobClaim } from './GenerationJobManager';
import type { ErrorTurnSnapshot } from '../conversations/announce';
import { filterPersistableAbortContent, hasPersistableAbortContent } from './abortContent';
import { savePrivateTextErrorTurn } from '../protection/private/submission';
import { isRedisStreamInterrupted } from './redisOutage';

type Jobs = Pick<
  GenerationJobManagerClass,
  | 'isRedis'
  | 'beginProviderExecution'
  | 'claimTerminalJob'
  | 'completeJob'
  | 'markProviderExecutionDrained'
>;

type Response = { text?: string; content?: unknown; unfinished?: boolean };
type Content = ReturnType<typeof filterPersistableAbortContent>;

type Failure<T> = {
  req: object;
  read: () => { content: unknown; turn: T };
  save: (
    req: object,
    turn: T & { errorText: string; receivedContent: Content | undefined },
  ) => Promise<ErrorTurnSnapshot | void>;
  settle: () => Promise<void>;
};

export interface ChatFinalization {
  begin(): Promise<void>;
  claim(response?: Response): Promise<TerminalJobClaim | null>;
  stopped(error: Error): boolean;
  fail(error: unknown, message: string): Promise<boolean>;
  failBackground(
    error: unknown,
    describe: () => string,
    options: { pausePersistenceFailed: boolean; isCompaction: boolean },
  ): Promise<boolean>;
  drain(release?: () => void | Promise<void>): Promise<void>;
}

export function createChatFinalization<T>({
  jobs,
  config,
  streamId,
  createdAt,
  provider,
  signal,
  failure,
}: {
  jobs: Jobs;
  config?: Partial<Pick<TAgentsEndpoint, 'redisFinalizationRecoveryTimeoutMs'>>;
  streamId: string;
  createdAt: number;
  provider?: string;
  signal: AbortSignal;
  failure: Failure<T>;
}): ChatFinalization {
  const redis = jobs.isRedis && provider != null;
  const scope = redis ? { expectedProviderExecutionId: provider } : undefined;
  const interrupted = () => isRedisStreamInterrupted(signal);
  const fail = (error: unknown, message: string) =>
    jobs.completeJob(streamId, message, createdAt, {
      ...scope,
      beforeErrorPublication: () =>
        savePrivateTextErrorTurn(failure.req, error, () => {
          const { content, turn } = failure.read();
          return failure.save(failure.req, {
            ...turn,
            errorText: message,
            receivedContent: interrupted() ? filterPersistableAbortContent(content) : undefined,
          });
        }),
      beforeTerminalCleanup: failure.settle,
    });
  return {
    async begin() {
      if (!provider) return;
      const timeout =
        config?.redisFinalizationRecoveryTimeoutMs ??
        DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS;
      const started = redis
        ? await jobs.beginProviderExecution(streamId, createdAt, provider, undefined, timeout)
        : await jobs.beginProviderExecution(streamId, createdAt, provider);
      if (!started) {
        throw Object.assign(new Error('Generation stopped before provider startup'), {
          code: 'RUN_REPLACED',
          status: 409,
        });
      }
    },
    async claim(response) {
      const wasInterrupted = interrupted();
      if (
        wasInterrupted &&
        response &&
        !response.text?.trim() &&
        !hasPersistableAbortContent(response.content)
      ) {
        throw signal.reason;
      }
      const claim = await jobs.claimTerminalJob(
        streamId,
        signal.aborted ? 'aborted' : 'complete',
        undefined,
        createdAt,
        { persistencePending: true, ...scope },
      );
      if (claim && response && wasInterrupted) {
        response.unfinished = true;
      }
      return claim;
    },
    stopped: (error) =>
      !interrupted() && (signal.aborted || error.message?.includes('abort') === true),
    fail,
    async failBackground(error, describe, { pausePersistenceFailed, isCompaction }) {
      // A failed pause save can only be terminalized by its exact action/epoch barrier.
      if (pausePersistenceFailed) return false;
      const message = describe();
      // A live compaction snapshot needs the same write barrier and settlement as the normal error path.
      return isCompaction ? fail(error, message) : jobs.completeJob(streamId, message, createdAt);
    },
    async drain(release) {
      try {
        if (provider) await jobs.markProviderExecutionDrained?.(streamId, createdAt, provider);
      } finally {
        await release?.();
      }
    },
  };
}

export async function beginChatProviderWithLease(
  finalization: ChatFinalization,
  jobs: GenerationJobManagerClass,
  config:
    | Partial<Pick<TAgentsEndpoint, 'redisFinalizationRecoveryTimeoutMs' | 'redisGenerationLease'>>
    | undefined,
  streamId: string,
  epoch: number,
  provider?: string,
): Promise<void> {
  if (!jobs.isRedis || !provider || !config?.redisGenerationLease) return finalization.begin();
  if (
    !(await jobs.beginFencedChatProvider(
      streamId,
      epoch,
      provider,
      config.redisFinalizationRecoveryTimeoutMs ?? DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS,
      config.redisGenerationLease,
    ))
  ) {
    throw Object.assign(new Error('Generation stopped before provider startup'), {
      code: 'RUN_REPLACED',
      status: 409,
    });
  }
}
