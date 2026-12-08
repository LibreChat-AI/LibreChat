import { randomUUID } from 'node:crypto';
import { ContentTypes, EModelEndpoint } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { LiveSteerExecution } from './live';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { withLiveSteerDelivery } from './delivery';
import { steerModel } from './spend';

type Delivery = Parameters<typeof withLiveSteerDelivery>;
type Approve = Parameters<Delivery[4]>[0]['approve'];
type Decision = { actor: Parameters<Approve>[0]; approvalId: string; text: string };
type Completion = {
  completion: TMessageContentParts[];
  metadata: { liveSteer: { context: 'fresh_text' } };
};

/** Server-only dependency, never populated from the request or YAML. */
export type BoundedSteerHost = Pick<Delivery[3], 'db' | 'publicGlobalPricing'> & {
  limits: NonNullable<Delivery[2]['limits']>;
  decide: (input: {
    context: 'fresh_text';
    answer: string;
    signal: AbortSignal;
    approve: Approve;
  }) => Promise<Decision | undefined>;
};

function unsupported(): never {
  throw new Error('Bounded steering is unavailable for this turn.');
}

export function prepareBoundedSteerTurn(
  host: BoundedSteerHost | undefined,
  req: Delivery[0],
  input: {
    agentId?: string;
    endpoint: string;
    protocol: number;
    exclusions: readonly unknown[];
    text: string;
  },
):
  | ((
      proof: Pick<LiveSteerExecution, 'conversationId' | 'createdAt' | 'signal'> & {
        executionId?: string;
        executionOwnerId?: string;
      },
      jobs: Delivery[3]['jobs'],
    ) => () => Promise<Completion>)
  | undefined {
  if (host == null) return;
  const { agentId, endpoint, protocol, exclusions, text } = input;
  const { user, config } = req;
  if (
    exclusions.some(Boolean) ||
    endpoint !== EModelEndpoint.agents ||
    protocol !== 2 ||
    !agentId ||
    !user?.id ||
    !user.tenantId ||
    getBalanceConfig(config)?.enabled ||
    getTransactionsConfig(config).enabled !== false
  ) {
    unsupported();
  }
  const { id: userId, tenantId } = user;
  const { limits, decide, db, publicGlobalPricing } = host;
  return (proof, jobs) => {
    const { executionId, executionOwnerId } = proof;
    if (!executionId || !executionOwnerId) unsupported();
    const execution: LiveSteerExecution = {
      ...proof,
      executionId,
      executionOwnerId,
      agentId,
      userId,
      tenantId,
      provider: EModelEndpoint.openAI,
      model: steerModel,
    };
    return async () => {
      try {
        const result = await withLiveSteerDelivery(
          req,
          execution,
          { text, limits },
          { jobs, db, publicGlobalPricing },
          async ({ initial, approve, deliver }): Promise<Completion> => {
            const answer = await initial();
            const completion: TMessageContentParts[] = [{ type: ContentTypes.TEXT, text: answer }];
            const signal = AbortSignal.any([execution.signal, AbortSignal.timeout(30_000)]);
            let remove = () => {};
            const ended = new Promise<undefined>((resolve) => {
              const abort = () => resolve(undefined);
              if (signal.aborted) return abort();
              signal.addEventListener('abort', abort, { once: true });
              remove = () => signal.removeEventListener('abort', abort);
            });
            try {
              const decision = signal.aborted
                ? undefined
                : await Promise.race([
                    ended,
                    decide({ context: 'fresh_text', answer, signal, approve }),
                  ]);
              if (execution.signal.aborted) throw new Error('Bounded steering stopped.');
              if (decision != null && !signal.aborted) {
                const { actor, approvalId, text } = decision;
                const createdAt = Date.now();
                const result = await deliver(actor, approvalId, text);
                if (!result.ok) unsupported();
                completion.push(
                  { type: ContentTypes.STEER, steer: text, steerId: randomUUID(), createdAt },
                  { type: ContentTypes.TEXT, text: result.answer },
                );
              }
              return { completion, metadata: { liveSteer: { context: 'fresh_text' } } };
            } finally {
              remove();
            }
          },
        );
        if (!result.ok) unsupported();
        return result.value;
      } catch {
        // Provider and host exceptions can contain either leg's submitted text.
        throw new Error('Bounded steering did not complete.');
      }
    };
  };
}
