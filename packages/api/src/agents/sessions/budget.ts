import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { EModelEndpoint, ErrorTypes } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { OAIClientOptions, ServerRequest } from '~/types';
import type { GetAppConfigOptions } from '~/app/service';
import { readSessionStartTitle } from './origin';
import { isEnabled } from '~/utils/common';

const model = 'gpt-4o-mini-2024-07-18';
const context = 128_000;
const output = 16_384;
const base = 'https://api.openai.com/v1';
const url = `${base}/chat/completions`;
const ceiling = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const counter = z.number().int().nonnegative();
const delivery = z.object({ id: z.string().min(1).max(128), ceiling });
const body = z
  .object({
    model: z.literal(model),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['system', 'developer', 'user', 'assistant']),
            content: z.union([
              z.string(),
              z.array(z.object({ type: z.literal('text'), text: z.string() }).strict()),
            ]),
            name: z.string().optional(),
          })
          .strict(),
      )
      .min(1),
    stream: z.literal(false),
    n: z.literal(1).optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    frequency_penalty: z.number().optional(),
    presence_penalty: z.number().optional(),
    stop: z.union([z.string(), z.array(z.string())]).optional(),
    user: z.string().optional(),
    prompt_cache_key: z.string().optional(),
    prompt_cache_retention: z.literal('in_memory').optional(),
    service_tier: z.enum(['default', 'auto']).optional(),
    logprobs: z.literal(false).optional(),
  })
  .strict();
const usage = z.object({
  model: z.literal(model),
  usage: z.object({
    prompt_tokens: counter.max(context),
    completion_tokens: counter.max(output),
    prompt_tokens_details: z.object({ cached_tokens: counter.optional() }).nullish(),
  }),
});

type Pricing = Pick<AllMethods, 'getMultiplier' | 'getCacheMultiplier'>;
type Ledger = Pick<AllMethods, 'openRunBudget' | 'reserveRunSpend' | 'settleRunSpend'>;
type Configuration = NonNullable<OAIClientOptions['configuration']>;
export type SessionSpendFetch = NonNullable<Configuration['fetch']>;
type Fetch = SessionSpendFetch;

export type SessionRunBudgetPolicy = { id: string; ceiling: number; required: boolean };

export class SessionRunBudgetError extends Error {
  constructor(readonly code: 'SESSION_RUN_BUDGET_EXHAUSTED' | 'SESSION_RUN_BUDGET_UNAVAILABLE') {
    super(
      code === 'SESSION_RUN_BUDGET_EXHAUSTED'
        ? 'This session run reached its spend ceiling.'
        : 'Spend protection is unavailable for this session run.',
    );
  }
}

export function sessionBudgetFailure(error: unknown): string | undefined {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof SessionRunBudgetError) {
      return JSON.stringify({ type: ErrorTypes[error.code] });
    }
  }
}

const unavailable = () => new SessionRunBudgetError('SESSION_RUN_BUDGET_UNAVAILABLE');

function parseBody(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw unavailable();
  }
}

export function createSessionRunBudgetReader(
  load: (options: GetAppConfigOptions) => Promise<AppConfig>,
): () => Promise<number | undefined> {
  return async () =>
    (await load({ baseOnly: true, failClosed: true })).endpoints?.agents?.sessionRunBudget;
}

export function acceptsSessionCeiling(pinned?: number, current?: number): boolean {
  return current == null || (pinned != null && pinned <= current);
}

export function sessionRunBudgetPolicy(
  req:
    | {
        _isAgentTrigger?: boolean;
        body?: object;
      }
    | undefined,
  units: number | undefined,
  owner: { user?: string; tenant?: string; stream?: string; createdAt?: number; existing: boolean },
): SessionRunBudgetPolicy | undefined {
  const raw = req?.body && 'sessionRunBudget' in req.body ? req.body.sessionRunBudget : undefined;
  const trusted = req?._isAgentTrigger === true;
  const pinned = trusted && raw !== undefined ? delivery.safeParse(raw) : undefined;
  if (pinned?.success === false) throw unavailable();
  const required = pinned?.success === true;
  if (required && !acceptsSessionCeiling(pinned.data.ceiling, units)) throw unavailable();
  if (
    trusted &&
    !required &&
    units != null &&
    (readSessionStartTitle(req) != null ||
      (req.body && 'sessionRecipient' in req.body && req.body.sessionRecipient === true))
  )
    throw unavailable();
  if (!required && (trusted || units == null || !owner.existing)) return;
  const value = ceiling.safeParse(pinned && pinned.success ? pinned.data.ceiling : units);
  if (!owner.user || !owner.tenant || !owner.stream || owner.createdAt == null || !value.success) {
    if (required) throw unavailable();
    return;
  }
  const identity = pinned && pinned.success ? pinned.data.id : owner.createdAt;
  return {
    id: createHash('sha256')
      .update(JSON.stringify([owner.tenant, owner.user, owner.stream, identity]))
      .digest('hex'),
    ceiling: value.data,
    required,
  };
}

export function supportsSessionSpend(
  provider: string,
  endpoint: string,
  options: Partial<OAIClientOptions>,
): boolean {
  const config = options.configuration;
  return (
    provider === EModelEndpoint.openAI &&
    endpoint === EModelEndpoint.openAI &&
    options.firstPartyEndpoint === true &&
    options.model === model &&
    !options.useResponsesApi &&
    !config?.fetch &&
    !config?.defaultQuery &&
    (!config?.baseURL || config.baseURL.replace(/\/$/, '') === base)
  );
}

export function createSessionSpend(
  policy: SessionRunBudgetPolicy,
  ledger: Ledger,
  pricing: Pricing,
  transport: Fetch = globalThis.fetch,
  onReserved?: () => Promise<void>,
): Fetch {
  const args = { model };
  const prompt = Math.abs(pricing.getMultiplier({ ...args, tokenType: 'prompt' }));
  const completion = Math.abs(pricing.getMultiplier({ ...args, tokenType: 'completion' }));
  const cache = Math.abs(pricing.getCacheMultiplier({ ...args, cacheType: 'read' }) ?? prompt);
  if (![prompt, completion, cache].every((rate) => Number.isFinite(rate) && rate > 0))
    throw unavailable();
  let ready: Promise<void> | undefined;
  let armed: Promise<void> | undefined;
  return async (input, init) => {
    if (
      String(input) !== url ||
      init?.method?.toUpperCase() !== 'POST' ||
      typeof init.body !== 'string'
    )
      throw unavailable();
    const result = body.safeParse(parseBody(init.body));
    if (!result.success) throw unavailable();
    const { max_tokens, max_completion_tokens } = result.data;
    const max = Math.min(max_tokens ?? output, max_completion_tokens ?? output, output);
    // Use the provider's full context limit, not a local estimate of prompt tokens.
    const amount = Math.ceil(context * Math.max(prompt, cache) + max * completion);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw unavailable();
    if (amount > policy.ceiling) throw new SessionRunBudgetError('SESSION_RUN_BUDGET_EXHAUSTED');
    init.signal?.throwIfAborted();
    await (ready ??= ledger.openRunBudget(policy.id, policy.ceiling));
    const call = randomUUID();
    if (!(await ledger.reserveRunSpend(policy.id, call, amount))) {
      throw new SessionRunBudgetError('SESSION_RUN_BUDGET_EXHAUSTED');
    }
    if (onReserved) await (armed ??= onReserved());
    init.signal?.throwIfAborted();
    const request = { ...result.data, max_completion_tokens: max, service_tier: 'default' };
    delete request.max_tokens;
    const response = await transport(input, {
      ...init,
      body: JSON.stringify(request),
      redirect: 'error',
    });
    if (!response.ok) return response;
    const reported = await response
      .clone()
      .json()
      .catch(() => undefined);
    const parsed = usage.safeParse(reported);
    if (!parsed.success) throw unavailable();
    const {
      prompt_tokens: tokens,
      completion_tokens: generated,
      prompt_tokens_details: details,
    } = parsed.data.usage;
    const cached = details?.cached_tokens ?? 0;
    if (cached > tokens || generated > max) throw unavailable();
    const used = Math.ceil((tokens - cached) * prompt + cached * cache + generated * completion);
    if (used > amount) throw unavailable();
    await ledger.settleRunSpend(policy.id, call, amount, used);
    return response;
  };
}

export function prepareSessionSpend(
  policy: SessionRunBudgetPolicy | undefined,
  agents: readonly (Omit<Agent, 'tools'> & {
    tools?: readonly unknown[];
    toolDefinitions?: readonly unknown[];
    toolRegistry?: ReadonlyMap<string, unknown>;
    endpointTokenConfig?: object;
    codeEnvAvailable?: boolean;
    lazySubagentConfigs?: readonly unknown[];
    subagentAgentConfigs?: readonly unknown[];
    subagentGraphConfigs?: readonly unknown[];
  })[],
  hasExtras: boolean,
  db: Ledger & Pricing,
  onReserved?: () => Promise<void>,
): Fetch | undefined {
  if (!policy) return;
  const [agent] = agents;
  const parameters = (agent?.model_parameters ?? {}) as Partial<OAIClientOptions> & {
    fallbacks?: readonly unknown[];
  };
  if (
    agents.length !== 1 ||
    !agent ||
    hasExtras ||
    agent.tools?.length ||
    agent.toolDefinitions?.length ||
    agent.toolRegistry?.size ||
    agent.edges?.length ||
    agent.subagents?.enabled ||
    agent.lazySubagentConfigs?.length ||
    agent.subagentAgentConfigs?.length ||
    agent.subagentGraphConfigs?.length ||
    agent.sdk_runtime ||
    agent.codeEnvAvailable ||
    agent.endpointTokenConfig != null ||
    parameters.fallbacks?.length ||
    !supportsSessionSpend(agent.provider, agent.endpoint ?? agent.provider, parameters)
  ) {
    if (policy.required) throw unavailable();
    return;
  }
  return createSessionSpend(policy, db, db, undefined, onReserved);
}

export function applySessionSpend(options: Partial<OAIClientOptions>, fetch: Fetch): void {
  options.configuration = { ...options.configuration, baseURL: base, fetch, maxRetries: 0 };
  options.streaming = false;
  options.disableStreaming = true;
  options.maxRetries = 0;
}

export function isSessionSpendProtected(job: {
  sessionBudgetExecutionId?: string;
  providerExecutionId?: string;
}): boolean {
  return !!job.providerExecutionId && job.sessionBudgetExecutionId === job.providerExecutionId;
}

export function sessionBudgetPublisher(
  jobs: Pick<GenerationJobManagerClass, 'updateMetadata'>,
  stream: string | undefined,
  createdAt: number | undefined,
  execution: string | undefined,
  steerCapable: boolean,
): (() => Promise<void>) | undefined {
  if (steerCapable && stream && execution && createdAt != null) {
    return () =>
      jobs.updateMetadata(
        stream,
        {
          sessionBudgetExecutionId: execution,
          sessionMessageCapable: true,
        },
        createdAt,
      );
  }
}

export function rejectSessionBudgetModeration(env: NodeJS.ProcessEnv): RequestHandler {
  return (req, res, next) => {
    const request = req as ServerRequest & { _isAgentTrigger?: boolean };
    if (
      request._isAgentTrigger &&
      request.body &&
      'sessionRunBudget' in request.body &&
      isEnabled(env.OPENAI_MODERATION)
    ) {
      res.status(409).json({ code: 'SESSION_RUN_BUDGET_UNAVAILABLE' });
      return;
    }
    next();
  };
}
