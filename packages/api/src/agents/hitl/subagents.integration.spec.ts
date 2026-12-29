import * as http from 'http';
import { MemorySaver } from '@langchain/langgraph';
import { Constants, ContentTypes } from 'librechat-data-provider';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Run,
  Providers,
  HookRegistry,
  isToolInputInterrupt,
  InMemorySubagentTaskStore,
} from '@librechat/agents';
import type { TMessageContentParts, Agents } from 'librechat-data-provider';
import type { ToolExecuteBatchRequest } from '@librechat/agents';
import type { AddressInfo } from 'net';
import type { AskingToolBatchRequest } from './input';
import type { SubagentBuffer } from '../aggregation';
import { locateToolInputs } from '../aggregation';
import { askingToolHandler } from './input';

interface Call {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ModelMessage {
  role: string;
  content: unknown;
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

let web: http.Server;
let baseURL: string;
/** What each agent calls first. After that it says what it got. */
let script: Record<string, Call[]>;

beforeAll(async () => {
  web = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body) as { messages: ModelMessage[] };
    const read = (...roles: string[]) =>
      messages.filter(({ role }) => roles.includes(role)).map(({ content }) => textOf(content));
    const agent = /AGENT-(\w+)/.exec(read('system', 'developer').join(' '))?.[1] ?? '';
    const task = read('user').pop()?.replace(/\W/g, '').slice(-4);
    const results = read('tool');
    const calls = results.length === 0 ? (script[agent] ?? []) : [];
    const send = (delta: object, finish_reason: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({
          id: 'reply',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test',
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length > 0) {
      const tool_calls = calls.map(({ id, name, args }, index) => ({
        index,
        type: 'function',
        id: name === 'book' ? `${id}-${agent}-${task}` : id,
        function: { name, arguments: JSON.stringify(args) },
      }));
      send({ role: 'assistant', tool_calls });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: `${agent} read: ${results.join(' | ')}` });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(web.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
});

const book: Call = { id: 'book', name: 'book', args: {} };
const delegate = (id: string, subagent_type: string, more: object = {}): Call => ({
  id,
  name: String(Constants.SUBAGENT),
  args: { description: `task ${id}`, subagent_type, ...more },
});

const llm = () => ({
  model: 'gpt-4o-mini',
  apiKey: 'test-placeholder',
  streaming: true,
  streamUsage: false,
  configuration: { baseURL },
});

const agent = (agentId: string, more: object = {}) => ({
  agentId,
  provider: Providers.OPENAI,
  endpoint: Providers.OPENAI,
  clientOptions: llm(),
  instructions: `AGENT-${agentId}`,
  tools: [],
  toolDefinitions: [
    { name: 'book', description: '', parameters: { type: 'object' as const, properties: {} } },
  ],
  ...more,
});

interface Seen {
  id: string;
  mayAsk: boolean;
  answer?: unknown;
}

/** A run whose tool `book` asks whoever may be asked, and is told no where nobody can answer. */
async function build(saver: MemorySaver, seen: Seen[]) {
  const below = { type: 'below', name: 'Below', description: '', configId: 'below' };
  const child = {
    type: 'child',
    name: 'Child',
    description: '',
    configId: 'child',
    allowNested: true,
    agentInputs: agent('child', {
      subagentConfigs: [{ ...below, agentInputs: agent('below') }],
      maxSubagentDepth: 2,
    }),
  };
  const handle = (_event: string, data: ToolExecuteBatchRequest) => {
    const mayAsk = (data as AskingToolBatchRequest).mayAsk === true;
    data.resolve(
      data.toolCalls.map(({ id = '', inputResponse }) => {
        seen.push({ id, mayAsk, ...(inputResponse && { answer: inputResponse.answer }) });
        if (inputResponse) {
          const content = `booked ${JSON.stringify(inputResponse.answer)}`;
          return { toolCallId: id, status: 'success' as const, content };
        }
        const nobody = { toolCallId: id, status: 'error' as const, content: '' };
        return mayAsk
          ? { ...nobody, inputRequired: { request: { for: id } } }
          : { ...nobody, errorMessage: 'nobody can answer' };
      }),
    );
  };
  return Run.create({
    runId: 'run',
    graphConfig: {
      type: 'standard',
      llmConfig: { provider: Providers.OPENAI, ...llm() },
      agents: [agent('root', { subagentConfigs: [child], maxSubagentDepth: 3 })],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    hooks: new HookRegistry(),
    subagentTasks: { store: new InMemorySubagentTaskStore(), scopeId: 'scope' },
    customHandlers: { on_tool_execute: askingToolHandler({ handle } as never) },
    tokenCounter: (value) => String(value ?? '').length,
    indexTokenCountMap: {},
    humanInTheLoop: { enabled: true, maxToolInputRounds: 3 },
  });
}

/** Runs to the end and answers every question with the id of the call that asks. */
async function play(steps: Record<string, Call[]>) {
  script = steps;
  const seen: Seen[] = [];
  const saver = new MemorySaver();
  const pauses: Agents.ToolInputInterruptPayload[] = [];
  const config = {
    configurable: { thread_id: 'chat', user_id: 'person' },
    streamMode: 'values' as const,
    version: 'v2' as const,
  };
  let run = await build(saver, seen);
  await run.processStream({ messages: [new HumanMessage('go')] }, config);
  for (let payload = run.getInterrupt()?.payload; payload; payload = run.getInterrupt()?.payload) {
    if (!isToolInputInterrupt(payload)) throw new Error('Expected a question');
    if (pauses.length > 3) throw new Error(`Asked again: ${JSON.stringify(seen)}`);
    pauses.push(payload as unknown as Agents.ToolInputInterruptPayload);
    const { id, requests } = payload;
    const answers = Object.fromEntries(
      requests.map(({ tool_call_id }) => [tool_call_id, { for: tool_call_id }]),
    );
    run = await build(saver, seen);
    await run.resume({ type: 'tool_input', id, answers }, config);
  }
  const results = (run.getRunMessages() ?? [])
    .filter((message) => message.getType() === 'tool')
    .map((message) => textOf(message.content));
  return { seen, pauses, results };
}

const part = (id: string): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    tool_call: { id, name: Constants.SUBAGENT },
  }) as unknown as TMessageContentParts;

describe('a tool of a subagent that asks', () => {
  it('waits for the reader, and the answer reaches the call that asked', async () => {
    const { seen, pauses, results } = await play({
      root: [delegate('one', 'child')],
      child: [book],
    });
    expect(pauses).toHaveLength(1);
    expect(pauses[0].subagent).toMatchObject({ parent_tool_call_id: 'one' });
    const [{ tool_call_id: id }] = pauses[0].requests;
    expect(seen).toEqual([
      { id, mayAsk: true },
      { id, mayAsk: true, answer: { for: id } },
    ]);
    expect(results.join()).toContain('booked');
  }, 30_000);

  it('is found under the row of the reply when it runs below another subagent', async () => {
    const { pauses, results } = await play({
      root: [delegate('one', 'child')],
      child: [delegate('two', 'below')],
      below: [book],
    });
    expect(pauses).toHaveLength(1);
    expect(pauses[0].subagent).toMatchObject({ parent_tool_call_id: 'two' });
    const buffers = new Map([['one', { contentParts: [part('two')] } as SubagentBuffer]]);
    expect(locateToolInputs(pauses[0], [part('one')], buffers)).toMatchObject({
      subagent: { parent_tool_call_id: 'two', root_tool_call_id: 'one' },
    });
    expect(results.join()).toContain('booked');
  }, 30_000);

  it('asks for one subagent after the other when two run at once', async () => {
    const { seen, pauses, results } = await play({
      root: [delegate('aaaa', 'child'), delegate('bbbb', 'child')],
      child: [book],
    });
    expect(pauses.map(({ subagent }) => subagent?.parent_tool_call_id).sort()).toEqual([
      'aaaa',
      'bbbb',
    ]);
    const answered = seen.filter(({ answer }) => answer != null);
    expect(answered).toHaveLength(2);
    for (const { id, answer } of answered) expect(answer).toEqual({ for: id });
    expect(results.filter((result) => result.includes('booked'))).toHaveLength(2);
  }, 30_000);

  it('is told that nobody can answer when the subagent runs in the background', async () => {
    const { seen, pauses } = await play({
      root: [delegate('one', 'child', { run_in_background: true })],
      child: [delegate('two', 'below')],
      below: [book],
    });
    for (let tries = 0; seen.length === 0 && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(pauses).toEqual([]);
    expect(seen).toEqual([expect.objectContaining({ mayAsk: false })]);
  }, 30_000);
});
