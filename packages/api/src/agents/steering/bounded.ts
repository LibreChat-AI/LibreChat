import { HumanMessage } from '@langchain/core/messages';
import { EModelEndpoint } from 'librechat-data-provider';
import { GraphEvents, Providers, Run } from '@librechat/agents';
import type { OpenAIClientOptions, RunConfig, ModelEndData, IState } from '@librechat/agents';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { SteerContinuation, SteerMessage } from './spend';
import type { InitializeAgentDbMethods } from '../initialize';
import type { PrimaryAgentRequest } from '../authorized';
import type { BoundedSteerTransport } from './transport';
import type { LiveSteerExecution } from './live';
import type { ServerRequest } from '~/types';
import {
  createSteerRunSpend,
  hasSteerProviderOverrides,
  steerClientOptions,
  steerMaxOutput,
  steerModel,
} from './spend';
import { invalidLiveSteerTarget, readLiveSteerTarget, sameExecution } from './live';
import { hasModelBoundContentProtection } from '~/middleware/modelBoundContent';
import { createAgentExecutionContext } from '../runtime';
import { takeBoundedPrimaryAgent } from '../authorized';
import { isOwnedLiveSteerApproval } from './owner';
import { detachOnAbort } from '~/utils/promises';
import { initializeAgent } from '../initialize';

const provider = Providers.OPENAI;
type Spend = ReturnType<typeof createSteerRunSpend>;
type Jobs = Pick<
  GenerationJobManagerClass,
  'publishLiveSteerExecution' | 'readLiveSteerExecution' | 'getJobStore'
>;
type Request = PrimaryAgentRequest & Pick<ServerRequest, 'user' | 'config'>;

function unsupported(): never {
  throw new Error('STEER_PROFILE_UNSUPPORTED');
}

function validText(text: string): boolean {
  return typeof text === 'string' && text !== '' && Buffer.from(text).toString() === text;
}

/** Private phase-two path. The host explicitly drives the legs; no public queue or wake owns it. */
export async function withBoundedSteer<T>(
  req: Request,
  execution: Readonly<LiveSteerExecution>,
  input: { text: string; limits: Parameters<typeof createSteerRunSpend>[1] },
  deps: {
    db: InitializeAgentDbMethods;
    jobs: Jobs;
    transport?: BoundedSteerTransport;
    teardownMs?: number;
    /** Deployment-owned proof for this exact credential. Unknown pricing is ineligible. */
    publicGlobalPricing: (apiKey: string) => boolean;
  },
  invoke: (legs: {
    initial: () => Promise<string>;
    continue: (text: string, approval: SteerContinuation) => Promise<string>;
  }) => Promise<T>,
): Promise<T> {
  const owner = Object.freeze({ ...execution });
  const { text } = input;
  const limits = { ...input.limits };
  const { db, jobs, publicGlobalPricing, transport } = deps;
  const { user, config } = req;
  const agent = takeBoundedPrimaryAgent(req, owner.agentId);
  if (
    agent == null ||
    transport?.noReplay !== true ||
    transport.noRedirects !== true ||
    typeof transport.send !== 'function' ||
    typeof transport.startInitial !== 'function' ||
    invalidLiveSteerTarget(owner) ||
    agent.provider !== provider ||
    agent.model !== steerModel ||
    owner.provider !== provider ||
    owner.model !== steerModel ||
    owner.signal.aborted ||
    user?.id !== owner.userId ||
    user.tenantId !== owner.tenantId ||
    !validText(text) ||
    agent.text_only !== true ||
    agent.tools?.length ||
    agent.actions?.length ||
    agent.model_parameters?.web_search === true ||
    agent.edges?.length ||
    agent.agent_ids?.length ||
    agent.subagents?.enabled ||
    agent.sdk_runtime != null ||
    agent.tool_resources != null ||
    agent.instructionsPrompt != null ||
    agent.skills_enabled ||
    agent.skill_authoring_enabled ||
    agent.artifacts != null ||
    agent.code_environment_id ||
    agent.code_workspace_id ||
    config?.config?.outputProtection != null ||
    hasModelBoundContentProtection(config?.filters) ||
    config?.messageFilter?.pii != null ||
    hasSteerProviderOverrides()
  )
    unsupported();

  const resolved = await initializeAgent(
    {
      agent: { ...agent },
      runtime: createAgentExecutionContext({ user, appConfig: config, requestBody: {} }),
      allowedProviders: new Set(config?.endpoints?.agents?.allowedProviders),
      endpointOption: { endpoint: EModelEndpoint.agents },
      signal: owner.signal,
    },
    db,
  );
  const options = resolved.model_parameters as OpenAIClientOptions & { fallbacks?: unknown };
  const { configuration, apiKey, modelKwargs } = options;
  const maxTokens: unknown = modelKwargs?.max_completion_tokens;
  if (
    resolved.endpoint !== provider ||
    resolved.provider !== provider ||
    resolved.vision !== false ||
    resolved.tools.length ||
    resolved.toolDefinitions?.length ||
    resolved.toolRegistry?.size ||
    resolved.attachments.length ||
    resolved.subagents?.enabled ||
    resolved.additional_instructions ||
    Object.keys(resolved.toolContextMap).length ||
    Object.keys(resolved.dynamicToolContextMap ?? {}).length ||
    options.firstPartyEndpoint !== true ||
    options.model !== steerModel ||
    options.useResponsesApi === true ||
    options.fallbacks != null ||
    Object.keys(modelKwargs ?? {}).some((key) => key !== 'max_completion_tokens') ||
    configuration?.baseURL != null ||
    configuration?.fetch != null ||
    configuration?.defaultQuery != null ||
    configuration?.defaultHeaders != null ||
    configuration?.organization != null ||
    configuration?.project != null ||
    typeof maxTokens !== 'number' ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > steerMaxOutput ||
    !apiKey ||
    typeof apiKey !== 'string' ||
    !publicGlobalPricing(apiKey) ||
    owner.signal.aborted
  )
    unsupported();

  const instructions = resolved.instructions?.trim();
  if (instructions && !validText(instructions)) unsupported();
  const messages: SteerMessage[] = [];
  if (instructions) messages.push({ role: 'developer', content: instructions });
  messages.push({ role: 'user', content: text });

  const lifetime = new AbortController();
  const signal = AbortSignal.any([owner.signal, lifetime.signal]);
  let initialRequest: ReturnType<BoundedSteerTransport['startInitial']> | undefined;
  let active = true;
  const spend = createSteerRunSpend(owner, limits, {
    apiKey,
    initialMessages: messages,
    attest: () => {
      const current = jobs.readLiveSteerExecution(owner.conversationId);
      if (
        !active ||
        current == null ||
        current.signal !== owner.signal ||
        current.userId !== owner.userId ||
        current.tenantId !== owner.tenantId ||
        !sameExecution(current, owner) ||
        !publicGlobalPricing(apiKey)
      )
        return;
      return { path: 'primary', publicGlobalPricing: true, noTransportReplay: true };
    },
    signal,
    send: (request) => transport.send(request),
    sendInitial: (request) => {
      initialRequest = transport.startInitial(request);
      return initialRequest.response;
    },
  });

  const run = async (
    configuration: Spend['initial'],
    input: IState['messages'],
  ): Promise<string> => {
    const llm = steerClientOptions(apiKey, maxTokens, configuration);
    let answer: string | undefined;
    const handlers: RunConfig['customHandlers'] = {
      [GraphEvents.CHAT_MODEL_END]: {
        handle: (_event, data) => {
          const output = (data as ModelEndData)?.output;
          if (
            output?.response_metadata?.finish_reason === 'stop' &&
            typeof output.content === 'string' &&
            validText(output.content) &&
            !output.tool_calls?.length &&
            !output.invalid_tool_calls?.length
          )
            answer = output.content;
        },
      },
    };
    const graph = await Run.create<IState>({
      runId: owner.executionId,
      graphConfig: {
        type: 'standard',
        llmConfig: { ...llm, provider },
        agents: [
          {
            agentId: owner.agentId,
            provider,
            clientOptions: llm,
            instructions,
            vision: false,
            summarizationEnabled: false,
            maxContextTokens: resolved.maxContextTokens,
          },
        ],
      },
      customHandlers: handlers,
      tokenCounter: (message) => (typeof message.content === 'string' ? message.content.length : 0),
      langfuse: { enabled: false },
    });
    const leg = new AbortController();
    const requestSignal = AbortSignal.any([signal, leg.signal]);
    try {
      await graph.processStream(
        { messages: input },
        {
          configurable: { thread_id: owner.conversationId, user_id: owner.userId },
          signal: requestSignal,
          version: 'v2',
        },
      );
      if (
        requestSignal.aborted ||
        graph.getHaltReason() ||
        graph.getInterrupt() ||
        answer == null
      ) {
        throw new Error('STEER_LEG_INCOMPLETE');
      }
    } finally {
      leg.abort();
    }
    return answer;
  };

  let initial: Promise<string> | undefined;
  let next = false;
  let pending: Promise<string> | undefined;
  let unpublish: (() => void) | undefined;
  try {
    unpublish = jobs.publishLiveSteerExecution(owner);
    if (!unpublish) unsupported();
    return await invoke({
      initial() {
        if (!active || initial != null) throw new Error('SPEND_USED');
        return (initial = (async () => {
          const target = await readLiveSteerTarget(jobs.getJobStore(), owner);
          if (!target.ok || !active) unsupported();
          let answer: string;
          try {
            answer = await run(spend.initial, [new HumanMessage(text)]);
          } catch (error) {
            void initialRequest?.retire().catch(() => undefined);
            throw error;
          }
          const duration = deps.teardownMs ?? 30_000;
          const expires = performance.now() + duration;
          const teardown = AbortSignal.any([signal, AbortSignal.timeout(duration)]);
          const closed = await detachOnAbort(initialRequest?.retire(), teardown);
          teardown.throwIfAborted();
          if (closed !== true || performance.now() >= expires) {
            throw new Error('STEER_TEARDOWN_UNCONFIRMED');
          }
          return answer;
        })());
      },
      async continue(steer, approval) {
        if (!active || initial == null || next) throw new Error('SPEND_USED');
        if (
          !validText(steer) ||
          steer !== steer.replace(/\0/g, '').trim() ||
          !isOwnedLiveSteerApproval(approval.consume, approval.expiresAt)
        )
          unsupported();
        const receipt = { ...approval, scope: { ...approval.scope } };
        next = true;
        await initial;
        if (!active) throw new Error('SPEND_USED');
        const fresh: SteerMessage[] = [];
        if (instructions) fresh.push({ role: 'developer', content: instructions });
        fresh.push({ role: 'user', content: steer });
        const configuration = spend.continuation(receipt, fresh);
        return (pending = run(configuration, [new HumanMessage(steer)]));
      },
    });
  } finally {
    active = false;
    lifetime.abort();
    unpublish?.();
    await initial?.catch(() => undefined);
    await pending?.catch(() => undefined);
  }
}
