import { z } from 'zod';
import { isIP } from 'node:net';
import type { StoredResponseRecord, ResponseStorage } from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { BackgroundResponseQueueDependencies } from './queue';
import type { BoundAddress } from '~/app/origin';
import {
  mintBackgroundResponseWorkerToken,
  mintResponseResumeWorkerToken,
  RESPONSE_WORKER_TOKEN_EXPIRED,
} from './worker';
import { CONCURRENCY_RETRY_AFTER_SECONDS, CONCURRENT_RUNS_EXCEEDED } from '../limits/runs';
import { AgentTriggerDeliveryDeferredError } from '../triggers/engine';
import { AgentTriggerExecutionError } from '../triggers/host';
import { selfOriginFromAddress } from '~/app/origin';
import { wasNotTaken } from '../host/taken';
import { responseTenantId } from './scope';

export interface BackgroundResponseTransportDependencies {
  storage: ResponseStorage;
  /** A BoundAddress must come from the capable process's initialized server.address(). */
  getOrigin: () => string | BoundAddress;
  signingSecret: () => string;
  acknowledgementTimeoutMs: (record: StoredResponseRecord) => Promise<number>;
  fetch?: (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => ReturnType<typeof globalThis.fetch>;
}

const expiredWorkerCredential = z.object({
  error: z.object({ code: z.literal(RESPONSE_WORKER_TOKEN_EXPIRED) }),
});

const concurrencyRefusal = z.object({
  error: z.object({ code: z.literal(CONCURRENT_RUNS_EXCEEDED) }),
});

/** A stable identifier, never text: the refusal's code reaches the response's owner. */
const refusal = z.object({ error: z.object({ code: z.string().regex(/^[\w.-]{1,128}$/) }) });

/** Waits as long as the refusal asks, so a full user does not spend the delivery's attempts. */
function concurrencyDelayMs(response: globalThis.Response): number {
  const seconds = Number(response.headers.get('retry-after'));
  return (
    (Number.isFinite(seconds) && seconds > 0 ? seconds : CONCURRENCY_RETRY_AFTER_SECONDS) * 1000
  );
}

const acknowledgement = z.object({
  id: z.string(),
  object: z.literal('response'),
  model: z.string(),
  background: z.literal(true),
  store: z.literal(true),
  status: z.enum(['queued', 'in_progress', 'completed', 'cancelled', 'failed', 'incomplete']),
});

export function createBackgroundResponseTransport(
  deps: BackgroundResponseTransportDependencies,
): BackgroundResponseQueueDependencies['execute'] {
  return createResponseWorkerTransport(deps);
}

/** A consumed approval alone is not proof that its selected provider attempt started. */
export function createResponseResumeTransport(
  deps: BackgroundResponseTransportDependencies & {
    jobs: Pick<GenerationJobManagerClass, 'getJob'>;
  },
): BackgroundResponseQueueDependencies['execute'] {
  return createResponseWorkerTransport(deps, deps.jobs);
}

/** Only the capable local replica may execute this queue delivery, through Responses ingress. */
function createResponseWorkerTransport(
  deps: BackgroundResponseTransportDependencies,
  resumeJobs?: Pick<GenerationJobManagerClass, 'getJob'>,
): BackgroundResponseQueueDependencies['execute'] {
  async function receipt(record: StoredResponseRecord, current: StoredResponseRecord | null) {
    if (current?.generationCreatedAt == null) return;
    if (!resumeJobs)
      return { status: 'resumed' as const, generationCreatedAt: current.generationCreatedAt };
    if (
      !record.resume ||
      current.generationCreatedAt !== record.generationCreatedAt ||
      current.resume?.intentId !== record.resume.intentId ||
      current.resume.providerExecutionId !== record.resume.providerExecutionId ||
      current.sourceKeyId !== record.sourceKeyId ||
      current.agentId !== record.agentId ||
      current.conversationId !== record.conversationId
    )
      return;
    const identity = { generationCreatedAt: current.generationCreatedAt };
    if (['completed', 'failed', 'incomplete', 'cancelled'].includes(current.status))
      return { ...identity, status: 'settled' as const };
    if (current.resume.state !== 'admitted') return;
    const job = await resumeJobs.getJob(record.responseId);
    if (
      !job ||
      job.createdAt !== current.generationCreatedAt ||
      job.metadata.userId !== current.userId ||
      responseTenantId(job.metadata.tenantId) !== responseTenantId(current.tenantId) ||
      job.metadata.agent_id !== current.agentId ||
      job.metadata.conversationId !== current.conversationId ||
      job.metadata.responseMessageId !== current.responseId ||
      job.metadata.endpoint !== 'responses' ||
      job.metadata.providerExecutionId !== current.resume.providerExecutionId ||
      job.metadata.providerExecutionStartedId !== current.resume.providerExecutionId ||
      !job.metadata.providerExecutionOwnerId
    )
      return;
    return { ...identity, status: 'resumed' as const };
  }
  return async (
    record: StoredResponseRecord,
    signal?: AbortSignal,
  ): Promise<{
    status: 'started' | 'resumed' | 'settled';
    generationCreatedAt?: number;
  }> => {
    const listener = deps.getOrigin();
    const initialized = typeof listener !== 'string';
    const localOrigin = initialized ? selfOriginFromAddress(listener) : listener;
    if (!localOrigin || (initialized && !isIP(listener.address)))
      throw new Error('Background Responses requires the capable local listener');
    const origin = new URL(localOrigin);
    if (
      !['http:', 'https:'].includes(origin.protocol) ||
      origin.username ||
      origin.password ||
      (!initialized && !['127.0.0.1', '::1', '[::1]', 'localhost'].includes(origin.hostname))
    )
      throw new Error('Background Responses requires the capable local listener');
    const timeoutMs = await deps.acknowledgementTimeoutMs(record);
    const timeout = AbortSignal.timeout(timeoutMs);
    const token = resumeJobs
      ? mintResponseResumeWorkerToken(record, deps.signingSecret())
      : mintBackgroundResponseWorkerToken(record, deps.signingSecret());
    let response: globalThis.Response;
    try {
      response = await (deps.fetch ?? globalThis.fetch)(
        new URL('/api/agents/v1/responses', origin),
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'x-lc-response-worker': '1',
          },
          body: '{}',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
      );
    } catch {
      const current = await deps.storage.read(record, record.responseId);
      const confirmed = await receipt(record, current);
      if (confirmed) return confirmed;
      throw new AgentTriggerExecutionError(
        'Background response admission acknowledgement unavailable',
        {
          mode: 'fire',
          certainty: 'ambiguous',
          retryable: true,
          code: 'response_acknowledgement_unavailable',
        },
      );
    }
    const current = await deps.storage.read(record, record.responseId);
    const confirmed = await receipt(record, current);
    if (response.status === 409 && confirmed) {
      await response.body?.cancel();
      return confirmed;
    }
    if (resumeJobs && response.status === 409) {
      await response.body?.cancel();
      throw new AgentTriggerExecutionError('Response resume start acknowledgement unavailable', {
        mode: 'fire',
        certainty: 'ambiguous',
        retryable: true,
        code: 'response_resume_start_unconfirmed',
      });
    }
    if (!response.ok) {
      const classified = response.status < 500;
      const body = classified ? await response.json().catch(() => null) : undefined;
      if (response.status === 429 && concurrencyRefusal.safeParse(body).success)
        throw new AgentTriggerDeliveryDeferredError(
          'Background response waits for a free run slot',
          concurrencyDelayMs(response),
        );
      const expired = response.status === 401 && expiredWorkerCredential.safeParse(body).success;
      // A classified body has already been consumed; cancelling its locked reader would hide the
      // classified outcome with a stream error.
      if (!classified) await response.body?.cancel();
      const named = refusal.safeParse(body);
      /** A generation on record is one that an earlier try has started. */
      const notTaken = !confirmed && wasNotTaken(response);
      throw new AgentTriggerExecutionError('Background response admission rejected', {
        mode: 'fire',
        certainty: response.status >= 500 && !notTaken ? 'ambiguous' : 'definite',
        notTaken,
        retryable: expired || response.status >= 500 || response.status === 429,
        code: named.success ? named.data.error.code : 'response_admission_rejected',
        status: response.status,
      });
    }
    const body = acknowledgement.safeParse(await response.json().catch(() => null));
    if (
      !body.success ||
      body.data.id !== record.responseId ||
      body.data.model !== record.agentId ||
      !confirmed
    )
      throw new AgentTriggerExecutionError(
        'Background response acknowledgement identity unavailable',
        {
          mode: 'fire',
          certainty: 'ambiguous',
          retryable: true,
          code: 'response_acknowledgement_invalid',
        },
      );
    return resumeJobs ? confirmed : { ...confirmed, status: 'started' };
  };
}
