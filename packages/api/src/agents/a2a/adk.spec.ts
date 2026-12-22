import mongoose from 'mongoose';
import { StreamResponse, TaskState } from '@a2a-js/sdk';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  A2AQuestions,
  agentsEndpointSchema,
  ErrorTypes,
  EModelEndpoint,
} from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentCard, Part } from '@a2a-js/sdk';
import type { A2AServer, Script } from './server.helper';
import { startA2AServer, text } from './server.helper';
import recorded from './__fixtures__/adk.json';
import { createRun } from '../run';

/**
 * How an agent of another framework reports its work. `adk.json` is what the A2A server of Google
 * ADK 2.11 sent for an agent with a scripted model: `weather` calls a tool, `question` calls a
 * long-running one, `confirmation` one that needs an approval, `credential` one that needs a
 * sign-in. The recordings "with extension" are for a client that asks for ADK's own event format.
 */
type RunInput = Parameters<typeof createRun>[0];
type Recording = Exclude<keyof typeof recorded, 'card'>;

let server: A2AServer | undefined;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

afterEach(() => server?.close());

const replay = (name: Recording) => (script: Script) =>
  recorded[name].forEach((event) => script.send(StreamResponse.fromJSON(event)));

async function talk(
  execute: (script: Script) => Promise<void> | void,
  thread = 'conversation-adk',
) {
  /** The card as ADK writes it, which leaves out what is empty. */
  server = await startA2AServer(execute, (origin) => ({
    ...(recorded.card as unknown as AgentCard),
    supportedInterfaces: [
      { ...recorded.card.supportedInterfaces[0], url: `${origin}/rpc`, tenant: '' },
    ],
  }));
  const deltas: string[] = [];
  const reasoning: string[] = [];
  const steps: Array<{ name: string }> = [];
  const record =
    (target: string[]) =>
    (_event: string, data: { delta: { content?: Array<Record<string, string>> } }) => {
      for (const part of data.delta.content ?? []) target.push(part.text ?? part.think ?? '');
    };
  const runtime = { card: server.card, allowedAddresses: [server.address] };
  const agents = agentsEndpointSchema.parse({ sdkRuntimes: { travel: { a2a: runtime } } });
  const input: RunInput = {
    runId: 'response-1',
    agents: [
      {
        id: 'agent_remote',
        provider: EModelEndpoint.openAI,
        model: 'gpt-host-model',
        model_parameters: { model: 'gpt-host-model' },
        toolDefinitions: [{ name: 'ask_user_question', parameters: { type: 'object' } }],
        sdk_runtime: { id: 'travel', protocolVersion: 1 },
      },
    ] as unknown as RunInput['agents'],
    hitlCapable: true,
    signal: new AbortController().signal,
    conversationId: thread,
    user: { id: 'user-7', role: 'ADMIN' } as IUser,
    appConfig: { endpoints: { agents } } as unknown as AppConfig,
    a2aTurn: { text: 'Hello' },
    customHandlers: {
      on_message_delta: { handle: record(deltas) },
      on_reasoning_delta: { handle: record(reasoning) },
      on_run_step: {
        handle: (_event: string, data: { stepDetails: { tool_calls?: Array<{ name: string }> } }) =>
          void steps.push(...(data.stepDetails.tool_calls ?? [])),
      },
    } as unknown as RunInput['customHandlers'],
  };
  const run = await createRun(input);
  const config = {
    version: 'v2' as const,
    streamMode: 'values',
    configurable: { thread_id: thread, user_id: 'user-7' },
  };
  return {
    run,
    steps,
    answer: () => deltas.join(''),
    reasoning: () => reasoning.join(''),
    start: () => run.processStream({ messages: [new HumanMessage('Hello')] }, config),
    /** In a run that was built again, as after a restart. */
    resume: async (reply: string, id: string = A2AQuestions.REPLY) => {
      const next = await createRun({ ...input, a2aTurn: undefined, sessionStartSource: 'resume' });
      return next.resume({ answers: { [id]: reply } }, config);
    },
    card: () => JSON.stringify(run.getInterrupt()?.payload),
    sent: (): Part[] => {
      const { body } = server?.requests[server.requests.length - 1] ?? {};
      return JSON.parse(body ?? '{}').params.message.parts;
    },
  };
}

const done = (script: Script) => script.status(TaskState.TASK_STATE_COMPLETED);

const mark = (type: string, value: object): Part => ({
  content: { $case: 'data', value },
  metadata: { type },
  mediaType: '',
  filename: '',
});

describe('A2A agents that report their steps', () => {
  it('shows the last status of an ADK agent once, as the answer', async () => {
    const { start, answer, reasoning, steps } = await talk(replay('weather'));
    await start();
    expect(answer()).toBe('It is 21 degrees in Paris.');
    expect(reasoning()).toBe('The user wants the weather.\nLet me check. \n');
    expect(steps).toEqual([]);
  });

  it('keeps steps and thoughts out of the answer when they come as artifacts', async () => {
    const { start, answer, reasoning } = await talk(replay('weatherWithExtension'));
    await start();
    expect(answer()).toBe('Let me check. \n\nIt is 21 degrees in Paris.');
    expect(reasoning()).toBe('The user wants the weather.');
  });

  it('keeps streamed text when the same artifact goes on to report a tool call', async () => {
    const { start, answer, reasoning } = await talk((script) => {
      const thought = { ...text('Hm'), metadata: { thought: true } };
      script.artifact([thought], { id: 'one' });
      script.artifact([{ ...thought, content: { $case: 'text', value: 'm.' } }], {
        id: 'one',
        append: true,
      });
      script.artifact('Let me ', { id: 'one', append: true });
      script.artifact('check.', { id: 'one', append: true });
      script.artifact([mark('function_call', { id: 'c1', name: 'get_weather', args: '{}' })], {
        id: 'one',
      });
      script.artifact([mark('function_response', { id: 'c1', name: 'get_weather' })], {
        id: 'one',
      });
      script.artifact('It is ', { id: 'two' });
      script.artifact('sunny.', { id: 'two', append: true });
      script.artifact([], { id: 'two', append: true, last: true });
      done(script);
    });
    await start();
    expect(answer()).toBe('Let me check.\n\nIt is sunny.');
    expect(reasoning()).toBe('Hmm.');
  });

  it('still shows data that is no step', async () => {
    const { start, answer } = await talk((script) => {
      script.artifact([mark('table', { rows: 2 })], { last: true });
      done(script);
    });
    await start();
    expect(answer()).toContain('"rows": 2');
  });

  it('shows the words and the arguments of a question, and answers its call', async () => {
    const execute = jest.fn(replay('question')).mockImplementationOnce(replay('question'));
    const { start, resume, card, sent } = await talk(execute, 'conversation-adk-question');
    await start();
    expect(card()).toContain('This needs approval.');
    expect(card()).toContain('Refund 40 EUR?');
    execute.mockImplementation(done);
    await resume('Go ahead');
    expect(sent()).toEqual([
      {
        data: {
          id: expect.stringMatching(/^adk-/),
          name: 'ask_approval',
          response: { result: 'Go ahead' },
        },
        metadata: { adk_type: 'function_response' },
        mediaType: 'application/json',
      },
    ]);
  });

  it.each([
    ['approve', 'confirmation', { data: { response: { confirmed: true } } }],
    ['reject', 'confirmation', { data: { response: { confirmed: false } } }],
    ['yes, do it', 'confirmationWithExtension', { text: 'yes, do it' }],
  ] as const)('answers a confirmation with "%s"', async (reply, name, part) => {
    const execute = jest.fn(replay(name));
    const talking = await talk(execute, `conversation-adk-${reply}`);
    await talking.start();
    const card = talking.card();
    expect(card).toContain(`"id":"${A2AQuestions.APPROVAL}"`);
    expect(card).toContain(`"question":"refund (${server?.address})"`);
    expect(card).toContain('40');
    expect(card).not.toContain('FunctionResponse');
    execute.mockImplementation(done);
    await talking.resume(reply, A2AQuestions.APPROVAL);
    expect(talking.sent()).toHaveLength(1);
    expect(talking.sent()[0]).toMatchObject(part);
  });

  it('refuses to hand over a credential and cancels the task', async () => {
    const { start, answer } = await talk(replay('credential'));
    await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_QUESTION_UNSUPPORTED });
    for (let i = 0; i < 100 && !server?.canceled.length; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server?.canceled).toHaveLength(1);
    expect(answer()).toBe('');
  });
});
