import { z } from 'zod';
import { createHash } from 'node:crypto';
import { initializeModel } from '@librechat/agents';
import { isEphemeralAgentId } from 'librechat-data-provider';
import type { OpenAIClientOptions } from '@librechat/agents';
import type { ClientOptions } from 'openai';
import type { LiveSteerExecution, createLiveSteerApproval } from './live';
import type { TokenomicsDeps } from '~/endpoints/pricing';
import type { EndpointTokenConfig } from '~/types';
import { getProxyEnvConfig } from '~/utils/proxy';
import { createSteerSpendLedger } from './ledger';
import { sameExecution } from './live';

export const steerBaseURL = 'https://api.openai.com/v1';
export const steerModel = 'gpt-5.4-mini-2026-03-17';
export const steerMaxOutput = 128_000;
const url = `${steerBaseURL}/chat/completions`;
// Provider caps: developers.openai.com/api/docs/models/gpt-5.4-mini.
const maxInput = 272_000;
/** Rates are USD per million tokens, so the products are already in microdollars. */
export function resolveSteerBillingRates(
  model: string,
  endpoint: string,
  inputLimit: number,
  pricing: TokenomicsDeps,
  endpointTokenConfig?: EndpointTokenConfig,
): { input: number; output: number } {
  const valueKey = pricing.getValueKey(model, endpoint);
  let input = 0;
  let output = 0;
  // A billing tier can change with input length. Reserve the larger rate, even for a short call.
  for (const inputTokenCount of [0, inputLimit]) {
    const scope = { model, endpoint, valueKey, endpointTokenConfig, inputTokenCount };
    const prompt = Math.abs(pricing.getMultiplier({ ...scope, tokenType: 'prompt' }));
    input = Math.max(
      input,
      prompt,
      Math.abs(pricing.getCacheMultiplier({ ...scope, cacheType: 'read' }) ?? prompt),
      Math.abs(pricing.getCacheMultiplier({ ...scope, cacheType: 'write' }) ?? prompt),
    );
    output = Math.max(
      output,
      Math.abs(pricing.getMultiplier({ ...scope, tokenType: 'completion' })),
    );
  }
  return { input, output };
}

export function hasSteerProviderOverrides(): boolean {
  return (
    getProxyEnvConfig() != null ||
    !!process.env.OPENAI_REVERSE_PROXY ||
    !!process.env.OPENAI_ORGANIZATION ||
    !!process.env.OPENAI_PROJECT
  );
}

export type SteerMessage = { role: 'system' | 'developer' | 'user' | 'assistant'; content: string };
const message: z.ZodType<SteerMessage> = z.strictObject({
  role: z.enum(['system', 'developer', 'user', 'assistant']),
  content: z.string(),
});
const payload = z.strictObject({
  model: z.literal(steerModel),
  messages: z.array(message).min(1),
  service_tier: z.literal('default'),
  // Includes reasoning tokens, unlike a visible-text allowance.
  max_completion_tokens: z.int().min(1).max(steerMaxOutput),
  n: z.literal(1).optional(),
  stream: z.boolean().optional(),
  stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  store: z.literal(false).optional(),
});

type Code =
  | 'SPEND_USED'
  | 'SPEND_EXPIRED'
  | 'SPEND_ROUTE'
  | 'SPEND_PAYLOAD'
  | 'SPEND_APPROVAL'
  | 'SPEND_LIMIT'
  | 'SPEND_RESERVATION';

function deny(code: Code): never {
  // Fetch must reject rather than return a synthetic provider response.
  throw Object.assign(new Error(code), { code });
}

type Configuration = { fetch: NonNullable<ClientOptions['fetch']>; maxRetries: 0 };

/** Constructs one primary model, not a general-purpose agent graph. */
export function createSteerModel(
  apiKey: string,
  maxTokens: number,
  configuration: Configuration,
): ReturnType<typeof initializeModel> {
  return initializeModel({
    provider: 'openAI',
    clientOptions: steerClientOptions(apiKey, maxTokens, configuration),
  });
}

export function steerClientOptions(
  apiKey: string,
  maxTokens: number,
  configuration: Configuration,
): OpenAIClientOptions {
  return {
    apiKey,
    model: steerModel,
    firstPartyEndpoint: true,
    useResponsesApi: false,
    streaming: true,
    maxTokens,
    maxRetries: 0,
    modelKwargs: { service_tier: 'default', store: false },
    configuration: { ...configuration, baseURL: steerBaseURL, organization: null, project: null },
  };
}
type Approval = Parameters<typeof createLiveSteerApproval>;
type Consume = Extract<
  Awaited<ReturnType<typeof createLiveSteerApproval>>,
  { ok: true }
>['consume'];
type Attestation = {
  path: 'primary' | 'tool' | 'subagent' | 'fallback' | 'auxiliary';
  noTransportReplay: boolean;
};

export type SteerContinuation = {
  scope: Approval[1];
  expiresAt: Approval[2];
  consume: Consume;
  signal?: AbortSignal;
};

/** Unwired: the owner must prove exclusive ownership of all model paths and no wire replay. */
export function createSteerRunSpend(
  execution: Readonly<LiveSteerExecution>,
  limits: Parameters<typeof createSteerSpendLedger>[0],
  deps: {
    apiKey: string;
    signal?: AbortSignal;
    pricing: TokenomicsDeps;
    endpointTokenConfig?: EndpointTokenConfig;
    /** Verify the actual path and the transport's replay contract. */
    attest: (execution: Readonly<LiveSteerExecution>) => Attestation | undefined;
    initialMessages?: readonly SteerMessage[];
    send: (request: Request) => Promise<Response>;
    sendInitial?: (request: Request) => Promise<Response>;
  },
): {
  initial: Configuration;
  continuation: (approval: SteerContinuation, messages?: readonly SteerMessage[]) => Configuration;
} {
  const owner = Object.freeze({ ...execution });
  const actor = Object.freeze({ id: owner.userId, tenantId: owner.tenantId });
  const { apiKey, attest, send } = deps;
  const signal = deps.signal ? AbortSignal.any([deps.signal, owner.signal]) : owner.signal;
  if (
    isEphemeralAgentId(owner.agentId) ||
    owner.provider !== 'openAI' ||
    owner.model !== steerModel
  ) {
    deny('SPEND_ROUTE');
  }
  const rates = resolveSteerBillingRates(
    owner.model,
    owner.provider,
    maxInput,
    deps.pricing,
    deps.endpointTokenConfig,
  );
  const ledger = createSteerSpendLedger(limits);
  let continued = false;
  const checkRoute = (signal: AbortSignal): void => {
    const route = attest(owner);
    if (route?.path !== 'primary' || route.noTransportReplay !== true || signal.aborted) {
      deny('SPEND_ROUTE');
    }
  };
  const configuration = (
    approval?: SteerContinuation,
    messages?: readonly SteerMessage[],
  ): Configuration => {
    const expected = messages?.map(({ role, content }) => ({ role, content }));
    let used = false;
    return {
      maxRetries: 0,
      async fetch(input, init) {
        if (used) deny('SPEND_USED');
        used = true;
        const expired = () =>
          approval != null &&
          (!Number.isSafeInteger(approval.expiresAt) || Date.now() >= approval.expiresAt);
        if (expired()) deny('SPEND_EXPIRED');
        if (
          (typeof input !== 'string' && !(input instanceof URL)) ||
          String(input) !== url ||
          init?.method !== 'POST'
        ) {
          deny('SPEND_ROUTE');
        }
        const headers = new Headers(init.headers);
        if (
          !apiKey ||
          headers.get('authorization') !== `Bearer ${apiKey}` ||
          headers.has('openai-organization') ||
          headers.has('openai-project') ||
          headers.get('x-stainless-retry-count') !== '0'
        ) {
          deny('SPEND_ROUTE');
        }
        if (typeof init.body !== 'string') deny('SPEND_PAYLOAD');
        let json: unknown;
        try {
          json = JSON.parse(init.body);
        } catch {
          deny('SPEND_PAYLOAD');
        }
        const result = payload.safeParse(json);
        if (!result.success) deny('SPEND_PAYLOAD');
        if (
          expected != null &&
          (result.data.messages.length !== expected.length ||
            result.data.messages.some(
              ({ role, content }, i) =>
                role !== expected[i].role || content !== expected[i].content,
            ))
        )
          deny('SPEND_PAYLOAD');
        const bound = Math.ceil(
          maxInput * rates.input + result.data.max_completion_tokens * rates.output,
        );
        if (approval != null) {
          const { scope } = approval;
          const { messages } = result.data;
          const last = messages[messages.length - 1];
          if (
            !sameExecution(owner, scope) ||
            last?.role !== 'user' ||
            !last.content ||
            Buffer.from(last.content, 'utf8').toString('utf8') !== last.content ||
            createHash('sha256').update(last.content).digest('hex') !== scope.digest
          ) {
            deny('SPEND_APPROVAL');
          }
          if (!ledger.canReserveContinuation(bound, scope.maxSpendMicrousd)) deny('SPEND_LIMIT');
        }
        const bytes = new TextEncoder().encode(JSON.stringify(result.data));
        // Re-encode only the inspected fields. A stream body is not proof against every retry layer.
        const options: RequestInit & { duplex: 'half' } = {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          duplex: 'half',
          redirect: 'error',
          signal: AbortSignal.any([
            signal,
            ...(init.signal ? [init.signal] : []),
            ...(approval?.signal ? [approval.signal] : []),
          ]),
        };
        const request = new Request(url, options);
        checkRoute(request.signal);
        if (approval == null) {
          if (!ledger.reserveInitial(bound)) deny('SPEND_LIMIT');
          const response = await (deps.sendInitial ?? send)(request);
          // A successful status is necessary, not evidence of a live continuation boundary.
          if (response.ok) ledger.confirmInitial();
          return response;
        }
        if (!(await approval.consume(actor, approval.scope)).ok) deny('SPEND_APPROVAL');
        checkRoute(request.signal);
        if (expired()) deny('SPEND_EXPIRED');
        if (!ledger.reserveContinuation(bound, approval.scope.maxSpendMicrousd)) {
          deny('SPEND_RESERVATION');
        }
        return send(request);
      },
    };
  };
  return {
    initial: configuration(undefined, deps.initialMessages),
    continuation(approval, messages) {
      if (continued) deny('SPEND_USED');
      continued = true;
      return configuration({ ...approval, scope: Object.freeze({ ...approval.scope }) }, messages);
    },
  };
}
