import { logger } from '@librechat/data-schemas';
import { ContentTypes, UsageEvents } from 'librechat-data-provider';
import type {
  TCustomConfig,
  TTokenUsageEvent,
  TTransactionsConfig,
  TMessageContentParts,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type {
  RecordUsageDeps,
  RecordUsageParams,
  RecordUsageResult,
  FallbackTokenUsageParams,
  DetachedSubagentUsageRecorderParams,
} from '../usage';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { BulkWriteDeps, PricingFns } from '../transactions';
import type { EndpointTokenConfig } from '~/types/tokens';
import type { sendEvent } from '~/utils/events';
import type { UsageCharger } from '../charger';
import type { TurnScope } from '../scope';
import {
  computeUsageCostUSD,
  recordCollectedUsage,
  hasRecordedPrimaryUsage,
  buildModelEndUsageEvent,
  resolveAgentTokenConfig,
  hasRecordedProviderUsage,
  recordFallbackTokenUsage,
} from '../usage';
import { countFormattedMessageTokens } from '../client';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createUsageCharger } from '../charger';
import { readChatTurnState } from './state';

/** The database methods a chat turn bills with. */
export type UsageMethods = Pick<
  AllMethods,
  | 'spendTokens'
  | 'spendStructuredTokens'
  | 'getMultiplier'
  | 'getCacheMultiplier'
  | 'bulkInsertTransactions'
  | 'updateBalance'
  | 'isAgentTriggerPrincipalActive'
>;

type Balance = Partial<TCustomConfig['balance']> | null;
type Transactions = Partial<TTransactionsConfig>;
type TokenConfigByAgent = Map<string, EndpointTokenConfig | undefined>;

/** The rates of a turn: the agent's, each agent's in a graph, and the caller's own resolver. */
export interface TurnRates {
  endpointTokenConfig?: EndpointTokenConfig;
  endpointTokenConfigByAgentId?: TokenConfigByAgent;
  resolveEndpointTokenConfig?: (usage?: UsageMetadata | null) => EndpointTokenConfig | undefined;
}

/** What every charge of a turn names: who pays, for which conversation, message and model. */
export interface TurnUsage {
  /** The run's caller. Its user pays when the turn names no other user. */
  caller: Pick<TurnScope, 'user'> & { config?: Pick<AppConfig, 'interfaceConfig'> };
  /** The user the turn runs for, when the client has one. */
  user?: string | null;
  conversationId: string;
  messageId?: string;
  /** The sole possible responder for a turn-wide estimate. */
  agentId?: string;
  /** The model a usage entry names when it names none itself. */
  model?: string;
  rates: TurnRates;
}

/** What a chat client holds that its usage is charged with. */
export interface UsageClient {
  agentConfigs?: { readonly size: number };
  options: TurnRates & {
    req: TurnUsage['caller'];
    agent?: { id?: string; model_parameters?: { model?: string } } | null;
  };
  user?: string | null;
  conversationId: string;
  responseMessageId?: string;
  model?: string | null;
}

/**
 * The turn as a charge names it, read where the charge is made, so a recorder made earlier keeps
 * the values of its own moment. The model falls back to the agent's.
 */
export function turnUsage(client: UsageClient): TurnUsage {
  const { options } = client;
  return {
    caller: options.req,
    user: client.user,
    conversationId: client.conversationId,
    messageId: client.responseMessageId,
    agentId: client.agentConfigs?.size ? undefined : options.agent?.id,
    model: client.model ?? options.agent?.model_parameters?.model,
    rates: {
      endpointTokenConfig: options.endpointTokenConfig,
      endpointTokenConfigByAgentId: options.endpointTokenConfigByAgentId,
      resolveEndpointTokenConfig: options.resolveEndpointTokenConfig,
    },
  };
}

/** The user a turn's usage is charged to. */
export function payer({ user, caller }: Pick<TurnUsage, 'user' | 'caller'>): string {
  return user ?? caller.user.id;
}

/** The database methods and rates that one charge needs. */
export type ChargeMethods = Pick<RecordUsageDeps, 'spendTokens' | 'spendStructuredTokens'> &
  PricingFns & {
    bulkInsertTransactions: BulkWriteDeps['insertMany'];
    updateBalance: BulkWriteDeps['updateBalance'];
  };

/** What `recordCollectedUsage` writes with. */
export function usageDeps(methods: ChargeMethods): RecordUsageDeps {
  return {
    spendTokens: methods.spendTokens,
    spendStructuredTokens: methods.spendStructuredTokens,
    pricing: {
      getMultiplier: methods.getMultiplier,
      getCacheMultiplier: methods.getCacheMultiplier,
    },
    bulkWriteOps: {
      insertMany: methods.bulkInsertTransactions,
      updateBalance: methods.updateBalance,
    },
  };
}

/**
 * The rates of one usage entry in a graph of several endpoints (connected agents and subagents).
 * A known agent's config is authoritative, including `undefined`, which prices with built-in
 * rates. Only an untagged or unknown agent falls back to the primary config, so single-endpoint
 * graphs are unchanged.
 */
export function agentRates(
  rates: TurnRates,
  usage: UsageMetadata,
): EndpointTokenConfig | undefined {
  return resolveAgentTokenConfig({
    agentId: usage?.agentId,
    byAgentId: rates.endpointTokenConfigByAgentId,
    fallback: rates.endpointTokenConfig,
    resolver: rates.resolveEndpointTokenConfig,
    usage,
  });
}

export interface CollectedCharge {
  collectedUsage: UsageMetadata[];
  model?: string;
  context?: string;
  balance?: Balance;
  transactions?: Transactions;
  /**
   * Rates for usage that did not run on the agent's endpoint, such as activity labels on a
   * different `activityEndpoint`. Read only when `crossEndpoint` is true.
   */
  endpointTokenConfig?: EndpointTokenConfig;
  /**
   * True when this usage ran on a different endpoint than the agent, which makes
   * `endpointTokenConfig` authoritative even when it is `undefined`: a built-in endpoint prices
   * from the shared table, so `undefined` is a meaningful value there, not "no override".
   */
  crossEndpoint?: boolean;
}

/**
 * What `recordCollectedUsage` charges for the usage a turn collected. Usage on a different
 * endpoint than the agent is priced with the caller's rates as given; the agent's own usage is
 * priced per agent, since its config map cannot describe another endpoint.
 */
export function collectedUsageParams(turn: TurnUsage, charge: CollectedCharge): RecordUsageParams {
  const { context = 'message', crossEndpoint = false } = charge;
  return {
    user: payer(turn),
    conversationId: turn.conversationId,
    usageStats: turn.caller.config?.interfaceConfig?.usageStats,
    collectedUsage: charge.collectedUsage,
    model: charge.model ?? turn.model,
    context,
    messageId: turn.messageId,
    balance: charge.balance,
    transactions: charge.transactions,
    endpointTokenConfig: crossEndpoint
      ? charge.endpointTokenConfig
      : turn.rates.endpointTokenConfig,
    ...(crossEndpoint
      ? {}
      : { resolveEndpointTokenConfig: (usage: UsageMetadata) => agentRates(turn.rates, usage) }),
  };
}

export interface TurnCharger extends Pick<UsageCharger, 'handlers' | 'sink'> {
  /** Charges what is left at the end of the turn, and notes on the client what the answer took. */
  settle: () => Promise<void>;
}

/** Charges the model calls of a chat turn as they end, taken from what the turn holds. */
export function createTurnCharger(
  methods: ChargeMethods,
  client: UsageClient & { collectedUsage: UsageMetadata[]; usage?: RecordUsageResult },
  charge: Pick<CollectedCharge, 'balance' | 'transactions'> & { signal?: AbortSignal },
): TurnCharger {
  const { signal, balance, transactions } = charge;
  const { settle, handlers, sink } = createUsageCharger({
    signal,
    collectedUsage: client.collectedUsage,
    record: (collectedUsage, context) => {
      const turn = turnUsage(client);
      return recordCollectedUsage(usageDeps(methods), {
        ...collectedUsageParams(turn, { collectedUsage, context, balance, transactions }),
        hold: readChatTurnState(turn.caller).hold,
      });
    },
  });
  return {
    sink,
    handlers,
    settle: async () => {
      client.usage = (await settle(signal?.aborted === true)) ?? client.usage;
    },
  };
}

/** Where a subagent's usage goes while the parent turn streams. */
export interface SubagentUsageStream {
  /** Holds the turn's `ChatTurnState`, which names the stream of a resumable run. */
  caller: object;
  res?: Parameters<typeof sendEvent>[0] | null;
  appConfig?: AppConfig;
  responseMessageId?: string;
  jobCreatedAt?: number;
  /** The response's usage rollup, which the saved message's total is built from. */
  sink?: TTokenUsageEvent[] | null;
  /** Emits still writing; the turn awaits them before its job is cleaned up. */
  pending: Promise<void>[];
  /** How many subagent usage events the turn already sent. */
  seq: number;
  rates: TurnRates;
  jobs: Pick<typeof GenerationJobManager, 'emitChunk'>;
  send: typeof sendEvent;
  methods: Pick<UsageMethods, 'getMultiplier' | 'getCacheMultiplier'>;
}

/**
 * Sends each billed subagent call to the browser as an `on_token_usage` event tagged `subagent`,
 * which folds into the session's cost and totals but not the live gauge, with the authoritative
 * cost when `interface.contextCost` is on. Returns undefined when there is no stream to write to.
 *
 * Detached children can report usage after the parent client is gone, so every value the emitter
 * needs is copied now; the emitter never reads the turn's mutable state.
 */
export function createSubagentUsageEmitter(
  stream: SubagentUsageStream,
): ((usage: UsageMetadata) => Promise<void>) | undefined {
  const { res, jobs, send, methods, sink, pending, responseMessageId, jobCreatedAt } = stream;
  const streamId = readChatTurnState(stream.caller).streamId || null;
  if (!res && !streamId) {
    return undefined;
  }
  const includeCost = stream.appConfig?.interfaceConfig?.contextCost === true;
  const fallback = stream.rates.endpointTokenConfig;
  const byAgentId =
    stream.rates.endpointTokenConfigByAgentId instanceof Map
      ? new Map(stream.rates.endpointTokenConfigByAgentId)
      : stream.rates.endpointTokenConfigByAgentId;
  const pricing = {
    getMultiplier: methods.getMultiplier,
    getCacheMultiplier: methods.getCacheMultiplier,
  };
  let seq = stream.seq;
  return (usage) => {
    seq += 1;
    /** Prices the call and stays on the server, as for a call of the main agent. */
    const { agentId, ...event } = buildModelEndUsageEvent({
      usage,
      runId: jobCreatedAt != null ? `${responseMessageId}:${jobCreatedAt}` : responseMessageId,
      /** Unique per child call, for dedupe on reconnect and resume. */
      seq,
    });
    const data: TTokenUsageEvent = {
      ...event,
      usage_type: 'subagent',
      /** Priced with the subagent's own endpoint rates, which may differ from the parent's. */
      cost: includeCost
        ? computeUsageCostUSD(
            usage,
            pricing,
            resolveAgentTokenConfig({ agentId, byAgentId, fallback }),
          )
        : undefined,
    };
    if (data.cost != null) {
      /** The detached task collector saves this same object on the child message. */
      usage.cost = data.cost;
    }
    /** Folded into the rollup synchronously, whether or not the emit succeeds, so the saved
     *  total matches the live session. */
    sink?.push(data);
    /** The sink fires this without awaiting, so the turn keeps the promise and flushes it
     *  before cleanup: `emitChunk` persists before publishing, and cleanup must not race that
     *  persist or resumed clients miss billed subagent usage. */
    const emit = (async () => {
      try {
        if (streamId) {
          await jobs.emitChunk(
            streamId,
            { event: UsageEvents.ON_TOKEN_USAGE, data },
            { expectedCreatedAt: jobCreatedAt },
          );
        } else if (res) {
          send(res, { event: UsageEvents.ON_TOKEN_USAGE, data });
        }
      } catch (err) {
        logger.warn('[AgentClient] Failed to emit subagent usage', getSafeErrorMetadata(err));
      }
    })();
    pending.push(emit);
    return emit;
  };
}

/** What a detached child's recorder writes with: the turn's, and whether its owner may still pay. */
export function detachedUsageDeps(methods: UsageMethods): RecordUsageDeps {
  return { ...usageDeps(methods), isPrincipalActive: methods.isAgentTriggerPrincipalActive };
}

/**
 * Who and what a detached child's usage is charged to, taken when the recorder is made: the
 * child may report after the turn is gone.
 */
export function detachedUsageParams(
  turn: TurnUsage,
  balance?: Balance,
  transactions?: Transactions,
): DetachedSubagentUsageRecorderParams {
  return {
    user: payer(turn),
    conversationId: turn.conversationId,
    usageStats: turn.caller.config?.interfaceConfig?.usageStats,
    model: turn.model,
    messageId: turn.messageId,
    balance,
    transactions,
    endpointTokenConfig: turn.rates.endpointTokenConfig,
    endpointTokenConfigByAgentId: turn.rates.endpointTokenConfigByAgentId,
  };
}

export type FallbackCharge = Omit<FallbackTokenUsageParams, 'txMetadata' | 'usageStats'> & {
  model?: string;
  balance?: Balance;
  transactions?: Transactions;
};

/** Charges a response by counted text when the provider reported no usage for it. */
export function recordTurnFallbackUsage(
  methods: Pick<UsageMethods, 'spendTokens'>,
  turn: TurnUsage,
  { model, balance, transactions, ...charge }: FallbackCharge,
): Promise<void> {
  return recordFallbackTokenUsage(
    { spendTokens: methods.spendTokens },
    {
      ...charge,
      usageStats: turn.caller.config?.interfaceConfig?.usageStats,
      txMetadata: {
        agentId: turn.agentId,
        model,
        balance,
        transactions,
        messageId: turn.messageId,
        conversationId: turn.conversationId,
        user: payer(turn),
        endpointTokenConfig: turn.rates.endpointTokenConfig,
      },
    },
  );
}

type ContentParts = ReadonlyArray<TMessageContentParts | null | undefined>;

/** How many parts from before a pause are left after the content was filtered, which keeps its order. */
export function countSeededParts(
  before: ContentParts,
  after: ContentParts,
  seeded: number,
): number {
  const parts = new Set(before.slice(0, seeded));
  return after.filter((part) => parts.has(part)).length;
}

/** What a resumed run wrote after the pause. */
function writtenParts(parts: ContentParts, seeded: number): TMessageContentParts[] {
  return parts.slice(seeded).filter((part) => part != null);
}

interface ResumedClient {
  contentParts?: ContentParts;
  /** How many of the parts were there before the pause. */
  seededParts?: number;
  collectedUsage?: Parameters<typeof hasRecordedPrimaryUsage>[0];
  getStreamUsage?: () => Parameters<typeof hasRecordedProviderUsage>[0];
  getTokenCountForResponse?: (message: { content: ContentParts }) => number;
}

/**
 * The token count to save with a resumed message: counted from its whole content when the provider
 * reported no usage for what the resumed run wrote. Otherwise empty, so the save keeps the stored
 * count, as it does for a run that failed or wrote nothing.
 */
export function resumedTokenCount(
  client: ResumedClient | null | undefined,
  content: ContentParts,
): { tokenCount?: number } {
  const written = writtenParts(client?.contentParts ?? [], client?.seededParts ?? 0);
  if (
    !client?.getTokenCountForResponse ||
    written.length === 0 ||
    written.some((part) => part.type === ContentTypes.ERROR) ||
    hasRecordedPrimaryUsage(client.collectedUsage) ||
    hasRecordedProviderUsage(client.getStreamUsage?.())
  ) {
    return {};
  }
  return { tokenCount: client.getTokenCountForResponse({ content }) };
}

export type ResumedCharge = Omit<
  FallbackCharge,
  'model' | 'contentParts' | 'promptTokens' | 'completionTokens' | 'maxContextTokens'
> & {
  /** The whole response, with the parts from before the pause first. */
  contentParts: ContentParts;
  /** How many of those parts were there before the pause. */
  seeded: number;
  encoding: Parameters<typeof countFormattedMessageTokens>[1];
  /** True for a turn that another service bills. */
  unbilled?: boolean;
};

/**
 * Charges what a resumed run wrote, by counted text, when the provider reported no usage for it.
 * The paused run was already charged for its prompt and its own text, so neither counts again.
 */
export async function recordResumedFallbackUsage(
  methods: Pick<UsageMethods, 'spendTokens'>,
  turn: TurnUsage,
  { seeded, encoding, unbilled, contentParts, ...charge }: ResumedCharge,
): Promise<void> {
  const written = writtenParts(contentParts, seeded);
  if (unbilled || written.length === 0) {
    return;
  }
  await recordTurnFallbackUsage(methods, turn, {
    ...charge,
    model: turn.model,
    contentParts: written,
    completionTokens: countFormattedMessageTokens(
      { role: 'assistant', content: written },
      encoding,
    ),
  });
}
