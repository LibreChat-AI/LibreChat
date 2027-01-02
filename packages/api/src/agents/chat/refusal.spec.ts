/**
 * Models that refuse tools, against the real graph and a local OpenAI-compatible provider that
 * answers a request with tools as Ollama does (`server/routes.go`, `scheduleError`).
 */
import mongoose from 'mongoose';
import { createServer } from 'http';
import { tool } from '@librechat/agents/langchain/tools';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Providers, GraphEvents } from '@librechat/agents';
import { EModelEndpoint, Tools } from 'librechat-data-provider';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { AddressInfo } from 'net';
import type { ContextUsageSink } from '~/agents/meter';
import type { TurnScope } from '~/agents/scope';
import { createPromptSearch, createRefusals, preparePromptSearch } from './refusal';
import { LazyMongoSaver, __resetCheckpointerForTests } from '~/agents/checkpointer';
import { createTerminalRunErrorObserver } from '~/agents/failures';
import { recordContextUsage } from '~/agents/meter';
import { isToolsRefusal } from '~/agents/errors';
import { createRunLoop } from '~/agents/loop';
import { updateChatTurnState } from './state';

const REFUSAL = 'registry.ollama.ai/library/gemma3:4b does not support tools';
const QUESTION = 'How long is the notice period?';
const definition = {
  name: Tools.file_search,
  description: 'Searches files',
  parameters: { type: 'object' as const, properties: { query: { type: 'string' } } },
};

interface ProviderRequest {
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
}

const requests: ProviderRequest[] = [];
let refuse: (request: ProviderRequest) => [number, string] | undefined;
const server = createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on('data', (part: Buffer) => parts.push(part));
  req.on('end', () => {
    const request: ProviderRequest = JSON.parse(Buffer.concat(parts).toString('utf8'));
    requests.push(request);
    const refused = refuse(request);
    if (refused) {
      res.writeHead(refused[0], { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: refused[1], type: 'api_error' } }));
      return;
    }
    const chunk = (fields: object) =>
      `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', ...fields })}\n\n`;
    const choice = (delta: object, finish_reason: string | null = null) =>
      chunk({ choices: [{ index: 0, delta, finish_reason }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(choice({ role: 'assistant', content: 'Forty days.' }));
    res.write(choice({}, 'stop'));
    res.write(
      chunk({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } }),
    );
    res.end('data: [DONE]\n\n');
  });
});

beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)));
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);
beforeEach(() => {
  requests.length = 0;
  refuse = ({ tools }) => (tools?.length ? [400, REFUSAL] : undefined);
});

function setup({
  definitions = [definition],
  compares = false,
  direct = true,
  outputProtection = false,
  pauses = false,
  refusals = createRefusals(),
  find = async () =>
    'File: terms.pdf\nAnchor: \\ue202turn0file0 (terms.pdf)\nRelevance: 0.9\nContent: 40 days\n',
}: {
  definitions?: { name: string; description?: string }[];
  compares?: boolean;
  direct?: boolean;
  outputProtection?: boolean;
  /** Tools may wait for an approval, so the run gets a checkpointer. */
  pauses?: boolean;
  refusals?: ReturnType<typeof createRefusals>;
  find?: (query: string) => Promise<string>;
} = {}) {
  const { port } = server.address() as AddressInfo;
  const agent = {
    id: 'ephemeral',
    name: 'ephemeral',
    provider: Providers.OPENAI,
    endpoint: 'Ollama',
    instructions: 'Answer.',
    tools: [],
    toolDefinitions: definitions,
    toolRegistry: new Map(definitions.map((entry) => [entry.name, entry])),
    dynamicToolContextMap: { [Tools.file_search]: 'Use file_search for terms.pdf.' },
    maxContextTokens: 20_000,
    model_parameters: {
      model: 'gemma3:4b',
      apiKey: 'test-key',
      streaming: true,
      streamUsage: true,
      configuration: { baseURL: `http://127.0.0.1:${port}/v1` },
    },
  };
  const scope = {
    user: { id: 'user-1' },
    config: outputProtection ? { config: { outputProtection: { version: 1 } } } : {},
  } as unknown as TurnScope;
  if (direct) updateChatTurnState(scope, { fileSearch: { offered: true, fullContext: false } });
  const query = jest.fn(find);
  const provisionFiles = jest.fn(async () => undefined);
  preparePromptSearch(scope, (compares ? [agent, agent] : [agent]) as never, {
    provisionFiles,
    loadTools: async () => ({
      loadedTools: [
        tool(async (input: { query: string }) => [await query(input.query), undefined], {
          ...definition,
          responseFormat: 'content_and_artifact',
          schema: { ...definition.parameters, required: ['query'] },
        }),
      ],
    }),
  });

  const content: unknown[] = [];
  const text: string[] = [];
  const usage: unknown[] = [];
  const settled: string[] = [];
  const finish = jest.fn();
  const controller = new AbortController();
  const observer = createTerminalRunErrorObserver({
    source: 'test',
    protectionEnabled: false,
    logger: { error: jest.fn() },
  });
  const sink: ContextUsageSink = { latest: null, count: 0 };
  const toolCounts: number[] = [];
  const turn = async (messages: BaseMessage[] = [new HumanMessage(QUESTION)]) => {
    const loop = await createRunLoop(
      {
        runId: 'response-1',
        signal: controller.signal,
        agents: [agent],
        hitlCapable: true,
        conversationId: 'conversation-1',
        tokenCounter: (message: BaseMessage) => String(message.content).length,
        appConfig: {
          endpoints: {
            [EModelEndpoint.agents]: pauses
              ? { toolApproval: { enabled: true }, checkpointer: { type: 'mongo' } }
              : {},
          },
        },
        modelCallbacks: [observer.modelCallback],
        rater: { rate: jest.fn(), finish },
        customHandlers: {
          [GraphEvents.ON_MESSAGE_DELTA]: {
            handle: (_event: string, data: { delta: { content: { text: string }[] } }) => {
              text.push(...data.delta.content.map((part) => part.text));
            },
          },
          [GraphEvents.ON_CONTEXT_USAGE]: {
            handle: (_event: string, data: NonNullable<ContextUsageSink['latest']>) => {
              toolCounts.push(data.breakdown.toolCount);
              recordContextUsage(sink, data, {});
            },
          },
          [GraphEvents.CHAT_MODEL_END]: {
            handle: (_event: string, data: { output?: { usage_metadata?: object } }) => {
              usage.push(data.output?.usage_metadata);
            },
          },
        },
      } as never,
      {
        revise: createPromptSearch(scope, {
          content,
          refusals,
          rows: [{ text: 'older' }, { text: QUESTION }],
          getModelError: observer.getUpstreamModelError,
        }),
      },
    );
    await loop.execute(
      (run) =>
        run.processStream({ messages: [...messages] }, {
          configurable: { thread_id: 'conversation-1' },
          version: 'v2',
        } as never),
      (outcome) => settled.push(outcome),
    );
  };
  return {
    sink,
    toolCounts,
    turn,
    text,
    usage,
    query,
    finish,
    settled,
    content,
    controller,
    provisionFiles,
  };
}

const offered = () => requests.map(({ tools }) => tools?.map((entry) => entry.function.name) ?? []);

describe('a direct chat whose model refuses tools', () => {
  jest.setTimeout(30_000);

  it('is answered once, without the tool and with the search result in the prompt', async () => {
    const { turn, text, usage, query, finish, settled, provisionFiles } = setup();
    await turn();

    expect(offered()).toEqual([[Tools.file_search], []]);
    expect(provisionFiles).toHaveBeenCalledTimes(1);
    expect(query.mock.calls).toEqual([['How long is the notice period?']]);
    const prompt = JSON.stringify(requests[1].messages);
    expect(prompt).toContain('40 days');
    expect(prompt).not.toContain('ue202');
    expect(prompt).not.toContain('Use file_search');
    expect(prompt.match(/How long is the notice period\?/g)).toHaveLength(1);
    expect(text.join('')).toBe('Forty days.');
    expect(usage).toEqual([expect.objectContaining({ input_tokens: 9, output_tokens: 3 })]);
    expect(settled).toEqual(['completed']);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it('asks the model without the tool from then on', async () => {
    const refusals = createRefusals();
    await setup({ refusals }).turn();
    requests.length = 0;
    const { turn, text } = setup({ refusals });
    await turn();
    expect(offered()).toEqual([[]]);
    expect(JSON.stringify(requests[0].messages)).toContain('40 days');
    expect(text.join('')).toBe('Forty days.');
  });

  it('tells the model when the files cannot be searched', async () => {
    const { turn } = setup({ find: () => Promise.reject(new Error('RAG is down')) });
    await turn();
    expect(JSON.stringify(requests[1].messages)).toContain('The files could not be searched.');
  });

  it('stops after the second error', async () => {
    refuse = () => [400, REFUSAL];
    const { turn, settled } = setup();
    await expect(turn()).rejects.toThrow('does not support tools');
    expect(offered()).toEqual([[Tools.file_search], []]);
    expect(settled).toEqual(['failed']);
  });

  it('keeps every other error', async () => {
    refuse = () => [400, 'Invalid schema for function file_search'];
    const { turn, query } = setup();
    await expect(turn()).rejects.toThrow('Invalid schema');
    expect(requests).toHaveLength(1);
    expect(query).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['other tools were chosen too', { definitions: [definition, { name: 'web_search' }] }],
    ['two models are compared', { compares: true }],
    ['a saved agent answers', { direct: false }],
    ['tool results are checked', { outputProtection: true }],
  ])('keeps the error when %s', async (_label, input) => {
    const { turn } = setup(input);
    await expect(turn()).rejects.toThrow('does not support tools');
    expect(requests).toHaveLength(1);
  });

  it.each<[string, (turn: ReturnType<typeof setup>) => void]>([
    ['a part of the answer exists', ({ content }) => content.push({ type: 'text' })],
    ['the person stopped the turn', ({ controller }) => controller.abort()],
  ])('makes no second request once %s', async (_label, act) => {
    const started = setup();
    refuse = () => {
      act(started);
      return [400, REFUSAL];
    };
    await expect(started.turn()).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe('what a refused run leaves behind', () => {
  jest.setTimeout(60_000);
  let mongo: MongoMemoryServer;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    __resetCheckpointerForTests();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('is no checkpoint, so every message reaches the model once, also in the next turns', async () => {
    const loads = jest.spyOn(LazyMongoSaver.prototype, 'getTuple');
    const stored = async () => {
      const names = ['agent_checkpoints', 'agent_checkpoint_writes'];
      const counts = names.map((name) => mongoose.connection.collection(name).countDocuments());
      return Promise.all(counts);
    };
    const said = ['First question', 'Second question', 'Third question'];
    const counted = () =>
      requests.map(({ messages }) =>
        said.map((text) => JSON.stringify(messages).split(text).length - 1),
      );
    const history: BaseMessage[] = [];
    const ask = async (text: string, refusals: ReturnType<typeof createRefusals>) => {
      requests.length = 0;
      loads.mockClear();
      history.push(new HumanMessage(text));
      const started = setup({ pauses: true, refusals });
      await started.turn(history);
      history.push(new AIMessage(started.text.join('')));
      expect(started.text.join('')).toBe('Forty days.');
      expect(await stored()).toEqual([0, 0]);
    };

    await ask(said[0], createRefusals());
    expect(loads).toHaveBeenCalled();
    expect(offered()).toEqual([[Tools.file_search], []]);
    expect(counted()).toEqual([
      [1, 0, 0],
      [1, 0, 0],
    ]);

    /** As in another server process, which has to learn about the model and can pause again. */
    const refusals = createRefusals();
    await ask(said[1], refusals);
    expect(loads).toHaveBeenCalled();
    expect(counted()).toEqual([
      [1, 1, 0],
      [1, 1, 0],
    ]);

    await ask(said[2], refusals);
    expect(loads).not.toHaveBeenCalled();
    expect(counted()).toEqual([[1, 1, 1]]);
    loads.mockRestore();
  });

  it('is not the count of context that the message box shows', async () => {
    const { turn, sink, toolCounts } = setup();
    await turn();
    expect(toolCounts).toEqual([1, 0]);
    expect(sink.latest?.breakdown).toMatchObject({ toolCount: 0, toolSchemaTokens: 0 });
  });
});

describe('createRefusals', () => {
  it('forgets a model after an hour and keeps the newest thousand', () => {
    let now = 0;
    const refusals = createRefusals(() => now);
    for (let i = 0; i <= 1000; i++) refusals.add(`model-${i}`);
    expect([refusals.has('model-0'), refusals.has('model-1')]).toEqual([false, true]);
    now = 60 * 60 * 1000;
    expect(refusals.has('model-1000')).toBe(false);
  });
});

describe('isToolsRefusal', () => {
  it.each<[string, number, string]>([
    ['Ollama', 400, `400 ${REFUSAL}`],
    ['Bedrock', 400, "This model doesn't support tool use."],
    ['Bedrock, streaming', 400, "This model doesn't support tool use in streaming mode."],
    [
      'LiteLLM',
      400,
      "litellm.UnsupportedParamsError: ollama does not support parameters: ['tools', 'tool_choice'], for model=gemma. To drop these, set `litellm.drop_params=True`",
    ],
    ['llama.cpp', 500, 'tools param requires --jinja flag'],
    [
      'vLLM',
      400,
      '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
    ],
    ['OpenRouter', 404, '404 No endpoints found that support tool use. Try disabling "x".'],
    ['OpenAI', 400, '400 tools is not supported in this model. For a list of supported models'],
    ['OpenAI, quoted', 400, "'tools' is not supported with this model."],
    ['Groq', 400, '`tool calling` is not supported with this model'],
    ['Gemini', 400, '[400 Bad Request] Function calling is not enabled for models/gemma-3-4b-it'],
    ['DeepSeek', 400, 'deepseek-reasoner does not support Function Calling'],
  ])('recognizes %s', (_provider, status, message) => {
    expect(isToolsRefusal(Object.assign(new Error(message), { status }))).toBe(true);
  });

  it('reads the status of an AWS error', () => {
    const error = Object.assign(new Error("This model doesn't support tool use."), {
      $metadata: { httpStatusCode: 400 },
    });
    expect(isToolsRefusal(error)).toBe(true);
  });

  it.each<[string, number | undefined, string]>([
    [
      'tools with reasoning',
      400,
      '400 Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions.',
    ],
    ['a tool choice', 400, 'tool_choice: type "tool" and "any" are not supported for this model.'],
    [
      'a forced tool choice',
      400,
      "This model doesn't support the toolConfig.toolChoice.tool field.",
    ],
    ['tools with another feature', 400, 'This model does not support tools with images'],
    ['another parameter', 400, "ollama does not support parameters: ['top_k'], for model=gemma"],
    ['an API version', 400, 'Function calling is not enabled for api version v1'],
    ['a rate limit', 429, `429 ${REFUSAL}`],
    ['a failed sign-in', 401, `401 ${REFUSAL}`],
    ['an error without a status', undefined, REFUSAL],
  ])('leaves %s alone', (_label, status, message) => {
    expect(isToolsRefusal(Object.assign(new Error(message), { status }))).toBe(false);
  });
});
