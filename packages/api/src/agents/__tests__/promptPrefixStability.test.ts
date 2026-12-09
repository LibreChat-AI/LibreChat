/**
 * Catches a change that moves bytes inside a cached prefix across the turns of a conversation:
 * tools, system prompt and history of each turn must start with the previous turn's request.
 * Each turn runs through the real `createRun`, the history helpers of `AgentClient.buildMessages`
 * (`createHistoryContextNote`) and the provider clients (OpenAI, a vLLM custom
 * endpoint, Anthropic, Google); the request is captured before the network.
 * `promptCache.stableContext` is on unless a test says otherwise. Cache markers are stripped
 * before comparing: they move to the newest messages by design.
 */
import { tool } from '@langchain/core/tools';
import { replaceSpecialVars } from 'librechat-data-provider';
import { formatAgentMessages, formatMessage, Providers } from '@librechat/agents';
import type { ContextUpdateMessage } from '../contextUpdates';
import { createHistoryContextNote, AGENT_TEMPORAL_INSTRUCTIONS_KEY } from '../contextUpdates';
import { buildWebSearchContext, buildWebSearchDynamicContext } from '~/tools/toolkits/web';
import { ContextPartKeys, contributeContext } from '../systemParts';
import { prependContextText } from '../client';
import { createRun } from '../run';

jest.setTimeout(30000);

const TIMEZONE = 'Africa/Nairobi';
const CAPTURED = 'request captured before network';

interface Conversation {
  startedAt: string;
  /** One entry per turn: when the turn started. */
  turnStarts: string[];
}

/** A: turns 1 and 2 on Monday evening, turn 3 after local midnight (Nairobi, UTC+3). */
const CONVERSATION_A: Conversation = {
  startedAt: '2026-03-09T20:00:00.000Z',
  turnStarts: ['2026-03-09T20:00:00.000Z', '2026-03-09T20:30:00.000Z', '2026-03-09T21:30:00.000Z'],
};
const CONVERSATION_B: Conversation = {
  startedAt: '2026-04-02T07:15:00.000Z',
  turnStarts: ['2026-04-02T07:15:00.000Z'],
};

const lookupTool = tool(async () => 'ok', {
  name: 'lookup_order',
  description: 'Looks up an order by its identifier.',
  schema: {
    type: 'object',
    properties: { orderId: { type: 'string', description: 'Order identifier' } },
    required: ['orderId'],
  },
});

const appConfigFor = (stableContext: boolean, includeTimestamps = false) => ({
  endpoints: {
    agents: { promptCache: { stableContext }, promptMessageTimestamps: includeTimestamps },
  },
});

/** Plays the turns up to `turn` through the history pass. */
function buildHistory(
  conversation: Conversation,
  turn: number,
  includeTimestamps: boolean,
  stableContext: boolean,
) {
  const rows: Array<Record<string, unknown> & ContextUpdateMessage> = [];
  let updates: Array<string | undefined> = [];
  for (let i = 0; i < turn; i++) {
    rows.push({
      messageId: `u${i + 1}`,
      isCreatedByUser: true,
      sender: 'User',
      text: `Question ${i + 1}`,
      createdAt: conversation.turnStarts[i],
    });
    const note = createHistoryContextNote({
      req: {
        conversationCreatedAt: conversation.startedAt,
        turnStartedAt: Date.parse(conversation.turnStarts[i]),
        body: { timezone: TIMEZONE },
        config: appConfigFor(stableContext, includeTimestamps),
      },
      messages: rows,
      agents: [{ dynamicToolContextMap: { web_search: 'stated' } }],
    });
    updates = rows.map((message, index) => note?.(message, index));
    if (i < turn - 1) {
      rows.push({
        messageId: `a${i + 1}`,
        isCreatedByUser: false,
        sender: 'Assistant',
        text: `Answer ${i + 1}`,
        createdAt: conversation.turnStarts[i],
      });
    }
  }
  const formatted = rows.map((message, index) => {
    const formattedMessage = formatMessage({ message: message as never });
    prependContextText(formattedMessage as never, updates[index], '\n\n');
    return formattedMessage;
  });
  return formatAgentMessages(formatted as never, {}).messages;
}

type ProviderCase = {
  name: string;
  provider: string;
  endpoint?: string;
  modelParameters: Record<string, unknown>;
};

type Captured = { system: unknown; tools: unknown; messages: unknown[] };

const RUNTIME_CONTEXT_MARKER = 'Conversation Date & Time:';
const STATIC_ADDITIONAL = 'Answer in the language of the user.';

const memoryFor = (turn: number) =>
  `Memory after turn ${turn}: prefers metric units, note ${turn * 104729}.`;
const ragFor = (turn: number) => `Retrieved context for question ${turn}: passage ${turn * 7919}.`;

interface AgentVariant {
  /** Adds query-dependent RAG context to `additional_instructions`. */
  rag?: boolean;
  /** Adds memory context, which the memory agent rewrites between turns. */
  memory?: boolean;
  /** Contributes memory and RAG context as per-turn parts, as `AgentClient` does. */
  declareVolatile?: boolean;
  /** Dates the runtime context by the turn start instead of the conversation start. */
  perTurnClock?: boolean;
  /** `promptCache.stableContext`; on unless a test says otherwise. */
  stableContext?: boolean;
}

function isCachePointBlock(value: unknown): boolean {
  return (
    value != null &&
    typeof value === 'object' &&
    Object.keys(value).length === 1 &&
    'cachePoint' in value
  );
}

function stripCacheMarkers(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => !isCachePointBlock(item)).map(stripCacheMarkers);
  }
  if (value != null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'cache_control')
        .map(([key, nested]) => [key, stripCacheMarkers(nested)]),
    );
  }
  return value;
}

const serialize = (value: unknown) => JSON.stringify(stripCacheMarkers(value));

async function captureTurn(
  providerCase: ProviderCase,
  conversation: Conversation,
  turn: number,
  includeTimestamps = false,
  variant: AgentVariant = {},
): Promise<Captured> {
  let captured: Captured | undefined;
  const stableContext = variant.stableContext ?? true;
  const now =
    variant.perTurnClock || !stableContext
      ? conversation.turnStarts[turn - 1]
      : conversation.startedAt;
  const rag = variant.rag ? ragFor(turn) : undefined;
  const memory = variant.memory ? memoryFor(turn) : undefined;
  const volatile = [rag, memory].filter(Boolean).join('\n\n');
  const tail: { additional_instructions?: string } = {};
  if (!variant.declareVolatile) {
    tail.additional_instructions = [STATIC_ADDITIONAL, volatile].filter(Boolean).join('\n\n');
  } else {
    contributeContext(tail, ContextPartKeys.artifacts, STATIC_ADDITIONAL);
    contributeContext(tail, ContextPartKeys.rag, rag);
    contributeContext(tail, ContextPartKeys.memory, memory);
  }
  const agent = {
    id: 'agent_stable',
    name: 'Stable Agent',
    provider: providerCase.provider,
    endpoint: providerCase.endpoint ?? providerCase.provider,
    instructions: 'You are a careful support assistant.',
    ...tail,
    toolContextMap: { web_search: buildWebSearchContext() },
    dynamicToolContextMap: {
      web_search: buildWebSearchDynamicContext(now),
      [AGENT_TEMPORAL_INSTRUCTIONS_KEY]: replaceSpecialVars({
        text: 'Today is {{current_date}}.',
        now,
        timezone: TIMEZONE,
      }),
    },
    tools: [lookupTool],
    maxContextTokens: 100000,
    model_parameters: { ...providerCase.modelParameters },
  };

  const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const raw = request ? await request.clone().text() : String(init?.body ?? '{}');
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (providerCase.provider === Providers.GOOGLE) {
      captured = {
        system: body.systemInstruction,
        tools: body.tools,
        messages: body.contents as unknown[],
      };
    } else if (providerCase.provider === Providers.ANTHROPIC) {
      captured = { system: body.system, tools: body.tools, messages: body.messages as unknown[] };
    } else {
      const messages = body.messages as Array<{ role: string }>;
      captured = {
        system: messages.filter((message) => message.role === 'system'),
        tools: body.tools,
        messages: messages.filter((message) => message.role !== 'system'),
      };
    }
    throw new Error(CAPTURED);
  });
  if (providerCase.provider === Providers.BEDROCK) {
    agent.model_parameters.client = {
      send: async (command: { input: Record<string, unknown> }) => {
        captured = {
          system: command.input.system,
          tools: command.input.toolConfig,
          messages: command.input.messages as unknown[],
        };
        throw new Error(CAPTURED);
      },
      config: {},
      destroy: () => undefined,
      middlewareStack: { add: () => undefined, use: () => undefined },
    };
  }

  try {
    const messages = buildHistory(conversation, turn, includeTimestamps, stableContext);
    const runId = `stability-${providerCase.name}-${turn}-${Math.random()}`;
    const run = await createRun({
      appConfig: appConfigFor(stableContext) as never,
      agents: [agent] as never,
      messages,
      runId,
      signal: new AbortController().signal,
      streaming: false,
      streamUsage: false,
    });
    await run
      .processStream({ messages }, { configurable: { thread_id: runId }, version: 'v2' })
      .catch(() => undefined);
  } finally {
    fetchMock.mockRestore();
  }
  if (captured == null) {
    throw new Error(`No request captured for ${providerCase.name}`);
  }
  return captured;
}

const PROVIDERS: ProviderCase[] = [
  {
    name: 'openAI',
    provider: Providers.OPENAI,
    modelParameters: { model: 'gpt-4.1', apiKey: 'test-key', maxRetries: 0 },
  },
  {
    name: 'custom OpenAI-compatible (vLLM)',
    provider: Providers.OPENAI,
    endpoint: 'vLLM',
    modelParameters: {
      model: 'local-model',
      apiKey: 'test-key',
      maxRetries: 0,
      configuration: { baseURL: 'https://vllm.invalid/v1' },
    },
  },
  {
    name: 'anthropic',
    provider: Providers.ANTHROPIC,
    modelParameters: { model: 'claude-sonnet-4-5', apiKey: 'test-key', maxRetries: 0 },
  },
  {
    name: 'google',
    provider: Providers.GOOGLE,
    modelParameters: { model: 'gemini-2.5-flash', apiKey: 'test-key', maxRetries: 0 },
  },
];

describe('prompt prefix stability', () => {
  describe.each(PROVIDERS.map((providerCase) => [providerCase.name, providerCase] as const))(
    '%s',
    (_name, providerCase) => {
      let turns: Captured[];
      let otherConversation: Captured;

      beforeAll(async () => {
        turns = [];
        for (let turn = 1; turn <= CONVERSATION_A.turnStarts.length; turn++) {
          turns.push(await captureTurn(providerCase, CONVERSATION_A, turn));
        }
        otherConversation = await captureTurn(providerCase, CONVERSATION_B, 1);
      });

      it('keeps tools and system identical across the turns of a conversation', () => {
        for (const turn of turns.slice(1)) {
          expect(JSON.stringify(turn.tools)).toBe(JSON.stringify(turns[0].tools));
          expect(serialize(turn.system)).toBe(serialize(turns[0].system));
        }
        expect(JSON.stringify(turns[0].tools)).toContain('lookup_order');
        for (const turn of turns) {
          expect(JSON.stringify(turn.system)).toContain(STATIC_ADDITIONAL);
          expect(JSON.stringify(turn.messages)).not.toContain(RUNTIME_CONTEXT_MARKER);
        }
        expect(JSON.stringify(turns[0])).toContain(
          `${RUNTIME_CONTEXT_MARKER} 2026-03-09T20:00:00.000Z`,
        );
      });

      it('starts each turn with the previous turn history, newest user message included', () => {
        for (let i = 1; i < turns.length; i++) {
          const previous = turns[i - 1].messages;
          const next = turns[i].messages.slice(0, previous.length);
          expect(serialize(next)).toBe(serialize(previous));
        }
      });

      it('announces the date change only in the first message after local midnight', () => {
        const lastUserText = (captured: Captured) =>
          JSON.stringify(captured.messages[captured.messages.length - 1]);
        expect(lastUserText(turns[0])).not.toContain('<context_update>');
        expect(lastUserText(turns[1])).not.toContain('<context_update>');
        expect(lastUserText(turns[2])).toContain('Current date changed to: 2026-03-10 (Tuesday)');
      });

      it('shares tools and the static system prefix with another conversation', () => {
        expect(JSON.stringify(otherConversation.tools)).toBe(JSON.stringify(turns[0].tools));
        const system = JSON.stringify(turns[0].system);
        const otherSystem = JSON.stringify(otherConversation.system);
        const runtimeContextIndex = system.indexOf(RUNTIME_CONTEXT_MARKER);
        if (runtimeContextIndex < 0) {
          /** The per-chat tail travels in the history; the whole system block is shared. */
          expect(otherSystem).toBe(system);
          return;
        }
        expect(otherSystem).not.toBe(system);
        expect(otherSystem.slice(0, runtimeContextIndex)).toBe(
          system.slice(0, runtimeContextIndex),
        );
      });
    },
  );

  it('renders send-time stamps identically on the turn and on later turns', async () => {
    const [openAI] = PROVIDERS;
    const turns: Captured[] = [];
    for (let turn = 1; turn <= CONVERSATION_A.turnStarts.length; turn++) {
      turns.push(await captureTurn(openAI, CONVERSATION_A, turn, true));
    }
    for (let i = 1; i < turns.length; i++) {
      const previous = turns[i - 1].messages;
      expect(JSON.stringify(turns[i].messages.slice(0, previous.length))).toBe(
        JSON.stringify(previous),
      );
    }
    expect(JSON.stringify(turns[2].messages)).toContain(
      'Message sent: 2026-03-09 23:30:00 +03:00 (Monday)',
    );
    expect(JSON.stringify(turns[2].messages[4])).toContain(
      'Current date changed to: 2026-03-10 (Tuesday)\\nMessage sent: 2026-03-10 00:30:00 +03:00 (Tuesday)',
    );
  });
});

async function playConversation(providerCase: ProviderCase, variant: AgentVariant) {
  const turns: Captured[] = [];
  for (let turn = 1; turn <= CONVERSATION_A.turnStarts.length; turn++) {
    turns.push(await captureTurn(providerCase, CONVERSATION_A, turn, false, variant));
  }
  return turns;
}

/** Texts that change from turn to turn without a user action. */
const perTurn = (index: number) => [memoryFor(index + 1), ragFor(index + 1)];

describe('per-turn context in additional_instructions', () => {
  describe.each(PROVIDERS.map((providerCase) => [providerCase.name, providerCase] as const))(
    '%s',
    (_name, providerCase) => {
      let turns: Captured[];

      beforeAll(async () => {
        turns = await playConversation(providerCase, {
          rag: true,
          memory: true,
          declareVolatile: true,
        });
      });

      it('sends every turn its own memory and RAG context and keeps tools identical', () => {
        turns.forEach((turn, index) => {
          expect(serialize(turn.tools)).toBe(serialize(turns[0].tools));
          for (const text of perTurn(index)) {
            expect(JSON.stringify([turn.system, turn.messages])).toContain(text);
          }
        });
      });

      it('keeps the memory and RAG context in the system prompt', () => {
        turns.forEach((turn, index) => {
          for (const text of perTurn(index)) {
            expect(JSON.stringify(turn.system)).toContain(text);
            expect(JSON.stringify(turn.messages)).not.toContain(text);
          }
        });
      });
    },
  );
});

describe('stableContext off', () => {
  describe.each(PROVIDERS.map((providerCase) => [providerCase.name, providerCase] as const))(
    '%s',
    (_name, providerCase) => {
      it('dates the runtime context by each turn and announces nothing in the history', async () => {
        const turns = await playConversation(providerCase, { stableContext: false });
        turns.forEach((turn, i) => {
          const request = JSON.stringify([turn.system, turn.messages]);
          expect(request).toContain(`${RUNTIME_CONTEXT_MARKER} ${CONVERSATION_A.turnStarts[i]}`);
          expect(JSON.stringify(turn.messages)).not.toContain('<context_update>');
        });
        const stamps = turns.map(
          (turn) =>
            /Conversation Date & Time: ([^"\\]+)/.exec(
              JSON.stringify([turn.system, turn.messages]),
            )?.[1],
        );
        expect(new Set(stamps).size).toBe(turns.length);
      });
    },
  );
});
