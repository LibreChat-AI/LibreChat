/**
 * Compaction near and at a full context, against the real SDK graph and a local
 * OpenAI-compatible server. The server stands in for a provider whose real limit is
 * below the budget LibreChat assumes, and rejects anything larger with the generic
 * "The provided request is not valid" that carries no context-length wording.
 */
import { z } from 'zod';
import { createServer } from 'http';
import { tool } from '@librechat/agents/langchain/tools';
import { GraphEvents, Providers, createTokenCounter } from '@librechat/agents';
import { AIMessage, ToolMessage, HumanMessage } from '@langchain/core/messages';
import type { SummarizeCompleteEvent, TokenCounter } from '@librechat/agents';
import type { IncomingMessage, Server, ServerResponse } from 'http';
import type { SummarizationConfig } from 'librechat-data-provider';
import type { BaseMessage } from '@langchain/core/messages';
import type { AddressInfo } from 'net';
import { createModelErrorTracker } from '~/agents/failures/tracker';
import { createRun } from '~/agents/run';

jest.mock('winston', () => ({
  createLogger: jest.fn(() => ({
    write: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  })),
  format: Object.assign(
    jest.fn((fn) => () => ({ transform: fn })),
    {
      combine: jest.fn(),
      colorize: jest.fn(),
      simple: jest.fn(),
      label: jest.fn(),
      timestamp: jest.fn(),
      printf: jest.fn(),
      errors: jest.fn(),
      splat: jest.fn(),
      json: jest.fn(),
    },
  ),
  addColors: jest.fn(),
  transports: { Console: jest.fn(), DailyRotateFile: jest.fn(), File: jest.fn() },
}));

const GENERIC = 'The model returned the following errors: The provided request is not valid';
const MARKER = 'SUMMARIZE-THE-CONVERSATION';
const BUDGET = 20_000;
/** The provider's real limit, well under the budget LibreChat assumes. */
const LIMIT = 10_000;
/** A limit a near-full request exceeds and a compacted retry fits. */
const RECOVERY_LIMIT = 15_000;

type Call = { summarization: boolean; tokens: number; rejected: boolean };

interface Provider {
  baseURL: string;
  calls: Call[];
  /** Rejects every model call (not summarizer calls), whatever its size. */
  rejectModelCalls: boolean;
  /** Fails every summarizer call with a server error. */
  failSummaries: boolean;
  limit: number;
  close: () => Promise<void>;
}

let counter: TokenCounter;

function contentText(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

function measure(messages: Array<{ content?: unknown }>): number {
  return messages.reduce(
    (total, message) => total + counter(new HumanMessage(contentText(message.content))),
    0,
  );
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'gpt-4.1-mini',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of req) {
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

async function startProvider(): Promise<Provider> {
  const provider = {
    calls: [] as Call[],
    rejectModelCalls: false,
    failSummaries: false,
    limit: LIMIT,
  } as Provider;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void readBody(req).then((raw) => {
      const body = JSON.parse(raw) as {
        stream?: boolean;
        messages: Array<{ content?: unknown }>;
      };
      const last = body.messages[body.messages.length - 1];
      const summarization = contentText(last?.content).includes(MARKER);
      const tokens = measure(body.messages);
      const rejected = tokens > provider.limit || (provider.rejectModelCalls && !summarization);
      provider.calls.push({ summarization, tokens, rejected });
      if (summarization && provider.failSummaries) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: 'summarizer unavailable', type: 'server_error' } }),
        );
        return;
      }
      if (rejected) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: GENERIC, type: 'upstream_error' } }));
        return;
      }
      const text = summarization ? 'Checkpoint: inspected the files; next step pending.' : 'Done.';
      if (body.stream !== true) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            created: 0,
            model: 'gpt-4.1-mini',
            choices: [
              { index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ role: 'assistant', content: text }));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  provider.baseURL = `http://127.0.0.1:${port}/v1`;
  provider.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return provider;
}

const readLog = tool(async () => 'unused', {
  name: 'read_log',
  description: 'Reads a log file',
  schema: z.object({ file: z.string() }),
});

const SENTENCE = 'The service logs show a retry storm between the gateway and the worker pool. ';

/**
 * Turns that each read a log. Tool-heavy turns put the size in tool output, which the SDK masks
 * in the request once usage is high; text-heavy turns put it in the conversation itself.
 */
function buildHistory(targetTokens: number, shape: 'tools' | 'text' = 'tools'): BaseMessage[] {
  const messages: BaseMessage[] = [];
  const [prose, output] = shape === 'tools' ? [1, 60] : [30, 1];
  let index = 0;
  while (measure(messages) < targetTokens) {
    const id = `call_${index}`;
    messages.push(new HumanMessage(`Inspect log file ${index}. ${SENTENCE.repeat(prose)}`));
    messages.push(
      new AIMessage({
        content: '',
        tool_calls: [{ id, name: 'read_log', args: { file: `log-${index}` }, type: 'tool_call' }],
      }),
    );
    messages.push(
      new ToolMessage({ tool_call_id: id, name: 'read_log', content: SENTENCE.repeat(output) }),
    );
    messages.push(new AIMessage(`Log ${index} shows the retry storm. ${SENTENCE.repeat(prose)}`));
    index += 1;
  }
  messages.push(new HumanMessage('What should we do next?'));
  return messages;
}

/**
 * One long agentic turn: a single request followed by tool rounds whose results carry a reference
 * key, so the SDK prefixes each with a `[ref: …]` marker after pruning. Every round sits inside the
 * retained turn, so summarization cannot shrink it.
 */
function buildAgenticTurn(targetTokens: number): BaseMessage[] {
  const messages: BaseMessage[] = [new HumanMessage('Investigate the retry storm.')];
  let index = 0;
  while (measure(messages) < targetTokens) {
    const id = `call_${index}`;
    messages.push(
      new AIMessage({
        content: '',
        tool_calls: [{ id, name: 'read_log', args: { file: `log-${index}` }, type: 'tool_call' }],
      }),
      new ToolMessage({
        tool_call_id: id,
        name: 'read_log',
        content: SENTENCE.repeat(4),
        additional_kwargs: { _refKey: `tool${index}turn0` },
      }),
    );
    index += 1;
  }
  return messages;
}

function tokenMap(messages: BaseMessage[]): Record<string, number> {
  return Object.fromEntries(messages.map((message, index) => [index, counter(message)]));
}

async function runTurn({
  provider,
  messages,
  summarizeOnly = false,
  compaction,
  modelCallbacks,
  tools = [],
}: {
  provider: Provider;
  messages: BaseMessage[];
  summarizeOnly?: boolean;
  compaction?: SummarizationConfig['compaction'];
  modelCallbacks?: Parameters<typeof createRun>[0]['modelCallbacks'];
  tools?: Array<typeof readLog>;
}) {
  const summaries: SummarizeCompleteEvent[] = [];
  const agent = {
    id: 'agent-overflow',
    name: 'Overflow Agent',
    provider: Providers.OPENAI,
    endpoint: Providers.OPENAI,
    instructions: 'Answer briefly.',
    tools,
    maxContextTokens: BUDGET,
    model_parameters: {
      model: 'gpt-4.1-mini',
      apiKey: 'test-key',
      streaming: true,
      maxRetries: 0,
      configuration: { baseURL: provider.baseURL },
    },
  };
  const run = await createRun({
    agents: [agent] as never,
    messages,
    indexTokenCountMap: tokenMap(messages),
    runId: `overflow-${Date.now()}`,
    signal: new AbortController().signal,
    summarizeOnly,
    modelCallbacks,
    summarizationConfig: { enabled: true, prompt: MARKER, compaction },
    tokenCounter: counter,
    customHandlers: {
      [GraphEvents.ON_SUMMARIZE_COMPLETE]: {
        handle: (_event: string, data: unknown) => {
          summaries.push(data as SummarizeCompleteEvent);
        },
      },
    } as never,
  });
  let error: unknown;
  try {
    await run.processStream(
      { messages },
      {
        configurable: { thread_id: `overflow-${Date.now()}` },
        recursionLimit: 50,
        version: 'v2',
      },
    );
  } catch (caught) {
    error = caught;
  }
  const runMessages = run.getRunMessages() ?? [];
  const last = runMessages[runMessages.length - 1];
  return { error, summaries, reply: last == null ? '' : contentText(last.content) };
}

describe('compaction near a full context window', () => {
  jest.setTimeout(60_000);
  let provider: Provider;

  beforeAll(async () => {
    counter = await createTokenCounter();
  });

  beforeEach(async () => {
    provider = await startProvider();
  });

  afterEach(async () => {
    await provider.close();
  });

  it('compacts manually at 100% of the budget by shrinking the summarizer input until it fits', async () => {
    const messages = buildHistory(BUDGET);

    const { error, summaries } = await runTurn({ provider, messages, summarizeOnly: true });

    expect(error).toBeUndefined();
    const summarizer = provider.calls.filter((call) => call.summarization);
    expect(provider.calls.every((call) => call.summarization)).toBe(true);
    expect(summarizer[0]).toEqual(expect.objectContaining({ rejected: true }));
    expect(summarizer[0].tokens).toBeGreaterThan(LIMIT);
    expect(summarizer[summarizer.length - 1]).toEqual(expect.objectContaining({ rejected: false }));
    expect(summarizer[summarizer.length - 1].tokens).toBeLessThanOrEqual(LIMIT);
    expect(summaries).toHaveLength(1);
  });

  it('keeps the signal on the summarizer when the host installs its own model callbacks', async () => {
    const messages = buildHistory(BUDGET);

    const { error, summaries } = await runTurn({
      provider,
      messages,
      summarizeOnly: true,
      modelCallbacks: [createModelErrorTracker().callback],
    });

    expect(error).toBeUndefined();
    expect(provider.calls[0].rejected).toBe(true);
    expect(provider.calls[provider.calls.length - 1].rejected).toBe(false);
    expect(summaries).toHaveLength(1);
  });

  it('fails the manual compaction at 100% when overflow recovery is turned off', async () => {
    const messages = buildHistory(BUDGET);

    const { summaries } = await runTurn({
      provider,
      messages,
      summarizeOnly: true,
      compaction: { overflowRecovery: false },
    });

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toEqual(expect.objectContaining({ rejected: true }));
    expect(summaries.every((event) => event.summary == null)).toBe(true);
  });

  it('compacts and retries once when the provider rejects a near-full prompt generically', async () => {
    provider.limit = RECOVERY_LIMIT;
    const messages = buildHistory(BUDGET * 0.85, 'text');

    const { error, summaries, reply } = await runTurn({
      provider,
      messages,
      compaction: { threshold: false },
    });

    expect(error).toBeUndefined();
    expect(reply).toBe('Done.');
    const model = provider.calls.filter((call) => !call.summarization);
    expect(model.map((call) => call.rejected)).toEqual([true, false]);
    expect(model[1].tokens).toBeLessThan(model[0].tokens);
    expect(summaries.length).toBeGreaterThanOrEqual(1);
  });

  it('surfaces the error after one retry instead of looping', async () => {
    provider.rejectModelCalls = true;
    provider.limit = RECOVERY_LIMIT;
    const messages = buildHistory(BUDGET * 0.85, 'text');

    const { error } = await runTurn({ provider, messages, compaction: { threshold: false } });

    expect(error).toBeDefined();
    expect(provider.calls.filter((call) => !call.summarization)).toHaveLength(2);
  });

  it('fails as before when overflow recovery is turned off', async () => {
    provider.limit = RECOVERY_LIMIT;
    const messages = buildHistory(BUDGET * 0.85, 'text');

    const { error } = await runTurn({
      provider,
      messages,
      compaction: { threshold: false, overflowRecovery: false },
    });

    expect(error).toBeDefined();
    expect(provider.calls.filter((call) => call.summarization)).toHaveLength(0);
    expect(provider.calls).toHaveLength(1);
  });

  it('compacts before the model call once the history crosses the threshold', async () => {
    provider.limit = Number.POSITIVE_INFINITY;
    const messages = buildHistory(BUDGET * 0.9);

    const { error, summaries, reply } = await runTurn({ provider, messages });

    expect(error).toBeUndefined();
    expect(reply).toBe('Done.');
    expect(provider.calls[0].summarization).toBe(true);
    const model = provider.calls.filter((call) => !call.summarization);
    expect(model).toHaveLength(1);
    expect(model[0].tokens).toBeLessThan(BUDGET * 0.5);
    expect(summaries).toHaveLength(1);
  });

  it('fits a payload that provider formatting pushes just past the budget', async () => {
    provider.limit = Number.POSITIVE_INFINITY;
    provider.failSummaries = true;
    const messages = buildAgenticTurn(BUDGET * 1.2);

    const { error, reply } = await runTurn({
      provider,
      messages,
      tools: [readLog],
      compaction: { threshold: false },
    });

    expect(error).toBeUndefined();
    expect(reply).toBe('Done.');
    const model = provider.calls.filter((call) => !call.summarization);
    expect(model).toHaveLength(1);
    expect(model[0].tokens).toBeLessThanOrEqual(BUDGET);
  });

  it('does not compact a history below the threshold', async () => {
    provider.limit = Number.POSITIVE_INFINITY;
    const messages = buildHistory(BUDGET * 0.5);

    const { error, summaries } = await runTurn({ provider, messages });

    expect(error).toBeUndefined();
    expect(provider.calls.map((call) => call.summarization)).toEqual([false]);
    expect(summaries).toHaveLength(0);
  });
});
