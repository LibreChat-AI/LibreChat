import { ErrorTypes } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { GenerationJobManager, LostRunHandler } from '~/stream/GenerationJobManager';
import type { BackgroundResponsesHost } from './responses/host';
import type { GenerationJob } from '~/types/stream';
import type { TicketLedger } from './host/ledger';
import type { StopGenerationDeps } from './stop';
import { LOST_JOB_ERROR } from '~/stream/interfaces/IJobStore';
import { isPrivateScheduleStream } from '~/schedules/private';
import { fixedGeneration } from '~/schedules/occurrence';
import { createTicketLedger } from './host/ledger';
import { withRunRecovery } from './host/context';
import { stopGeneration } from './stop';

export interface LostRunDependencies {
  jobs: StopGenerationDeps['jobs'] & Pick<typeof GenerationJobManager, 'completeJob'>;
  stop: Omit<StopGenerationDeps, 'jobs'>;
  findUser: (userId: string) => Promise<IUser | null>;
  getConfig: (user: IUser) => Promise<AppConfig>;
  /** Ends the ticket of an API run that was handed over: its answer may have ended for nobody. */
  tickets?: Pick<TicketLedger, 'end'>;
  /** Ends a stored response that is read later, which records its own end. */
  failResponse: BackgroundResponsesHost['failResponse'];
}

/** What the answer of a chat says after the part that was saved. */
const NOTICE = JSON.stringify({ type: ErrorTypes.RUN_PROCESS_LOST });

const API_PROTOCOLS = new Set<string | undefined>(['chat.completions', 'responses']);

/** A private occurrence is only stopped by its exact run. */
function privateTarget({ streamId, createdAt, metadata }: GenerationJob) {
  if (!isPrivateScheduleStream(streamId)) return undefined;
  const fixed = fixedGeneration(metadata, createdAt);
  const { providerExecutionId, checkpointNamespace } = metadata;
  if (!fixed || !providerExecutionId || !checkpointNamespace) return undefined;
  return { ...fixed, streamId, providerExecutionId, checkpointNamespace };
}

/**
 * Ends a run whose process died the way its kind ends: a chat keeps the part of the answer that
 * arrived, as after a Stop, and says that it failed; a scheduled run is recorded as failed. An API
 * run has nobody left to answer, so only its job ends. The caller has made sure that the dead
 * process saves nothing more.
 */
export function createLostRunHandler({
  tickets = createTicketLedger(),
  ...deps
}: LostRunDependencies): LostRunHandler {
  const fail = async ({ streamId, createdAt, metadata }: GenerationJob): Promise<void> => {
    if (metadata.runTicketId) await tickets.end(metadata.runTicketId);
    await deps.jobs.completeJob(streamId, LOST_JOB_ERROR, createdAt, {
      expectedProviderExecutionId: metadata.providerExecutionId,
    });
  };
  const endChat = async (job: GenerationJob): Promise<void> => {
    const { userId, tenantId } = job.metadata;
    const user = await deps.findUser(userId);
    if (!user) return fail(job);
    const config = await deps.getConfig(user);
    const ended = await stopGeneration(
      {
        streamId: job.streamId,
        job,
        user: { id: userId, tenantId },
        generationCreatedAt: job.createdAt,
        privateTarget: privateTarget(job),
        agents: config.endpoints?.agents,
        appConfig: config,
        interfaceConfig: config.interfaceConfig,
        failure: { notice: NOTICE, error: LOST_JOB_ERROR },
      },
      { ...deps.stop, jobs: deps.jobs },
    );
    if (!ended.ok)
      logger.warn(`[agents] A run whose process is gone was not ended: ${ended.error.code}`);
    if (ended.ok && ended.value.persistenceFailed)
      throw new Error('The answer of a run whose process is gone could not be saved');
  };
  return (job) => {
    const { userId, tenantId, endpoint, terminalPersistenceOwner } = job.metadata;
    return tenantStorage.run({ tenantId, userId }, () => {
      if (terminalPersistenceOwner === 'external')
        return withRunRecovery(job.metadata.runTicketId, () =>
          deps.failResponse({ userId, tenantId }, job.streamId),
        );
      return API_PROTOCOLS.has(endpoint) ? fail(job) : endChat(job);
    });
  };
}
