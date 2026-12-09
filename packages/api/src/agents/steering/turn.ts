import { randomUUID } from 'node:crypto';
import { ContentTypes, EModelEndpoint } from 'librechat-data-provider';
import type { TEndpointOption, TMessageContentParts, TPayload } from 'librechat-data-provider';
import type { TurnTitleDependencies, TurnTitleRequest } from '~/titles/turn';
import type { HandoffAdmission } from '~/conversations/handoff';
import type { RequestBody, ServerRequest } from '~/types';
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
  transport: NonNullable<Delivery[3]['transport']>;
  limits: NonNullable<Delivery[2]['limits']>;
  decisionMs?: Delivery[2]['decisionMs'];
  decide: (input: {
    context: 'fresh_text';
    answer: string;
    signal: AbortSignal;
    approve: Approve;
  }) => Promise<Decision | undefined>;
};

type TurnRequest = Delivery[0] &
  Pick<ServerRequest, 'resolvedConversation' | 'chatProjectContext'> & {
    _isAgentTrigger?: boolean;
    body: Pick<RequestBody, 'reasoningOverride'> &
      Pick<TPayload, 'files' | 'quotes' | 'manualSkills'>;
  };

type TurnInput = Pick<TPayload, 'isContinued' | 'isRegenerate' | 'editedContent'> & {
  endpointOption: Partial<Pick<TEndpointOption, 'agent_id' | 'endpoint' | 'chatProjectId'>>;
  protocol: number;
  text: string;
  handoff?: HandoffAdmission;
  generateTitle?: TurnTitleDependencies<TurnTitleRequest>['generate'] | null;
  isNewConvo: boolean;
  isScheduledFire: boolean;
  isCompaction: boolean;
  editedResponseMessageId?: string | null;
  overrideParentMessageId?: string | null;
  rawOverrideUserMessageId?: string | null;
  rawOverrideConversationId?: string | null;
  isRecoveredSteerRequest: boolean;
  hasQueuedTurnAdmissionSource: boolean;
};

function unsupported(): never {
  throw new Error('Bounded steering is unavailable for this turn.');
}

export function prepareBoundedSteerTurn(
  host: BoundedSteerHost | undefined,
  req: TurnRequest,
  input: TurnInput,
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
  const { endpointOption, protocol, text } = input;
  const { agent_id: agentId, endpoint } = endpointOption;
  const { user, config, body } = req;
  if (
    input.handoff ||
    input.generateTitle ||
    input.isNewConvo ||
    input.isScheduledFire ||
    req._isAgentTrigger ||
    input.isCompaction ||
    input.isContinued ||
    input.isRegenerate ||
    input.editedContent ||
    input.editedResponseMessageId ||
    input.overrideParentMessageId ||
    input.rawOverrideUserMessageId ||
    input.rawOverrideConversationId ||
    input.isRecoveredSteerRequest ||
    input.hasQueuedTurnAdmissionSource ||
    req.resolvedConversation?.chatProjectId ||
    endpointOption.chatProjectId ||
    req.chatProjectContext ||
    body.files?.length ||
    body.quotes?.length ||
    body.manualSkills?.length ||
    body.reasoningOverride ||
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
  const { limits, decisionMs, decide, db, publicGlobalPricing, transport } = host;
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
          { text, limits, decisionMs },
          { jobs, db, publicGlobalPricing, transport },
          async ({ initial, approve, deliver }): Promise<Completion> => {
            const answer = await initial();
            const completion: TMessageContentParts[] = [{ type: ContentTypes.TEXT, text: answer }];
            const signal = AbortSignal.any([
              execution.signal,
              AbortSignal.timeout(decisionMs ?? 30_000),
            ]);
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

export function sendTurnCompletion<Payload, Options, Result>(
  client: { sendCompletion: (payload: Payload, opts: Options) => Result },
  payload: Payload,
  opts: Options & { boundedCompletion?: () => Promise<Completion> },
): Result | Promise<Completion> {
  return opts.boundedCompletion?.() ?? client.sendCompletion(payload, opts);
}
