import mongoose from 'mongoose';
import { StreamResponse, TaskState } from '@a2a-js/sdk';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createContentAggregator } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  A2AQuestions,
  A2A_STEP_TOOL,
  agentsEndpointSchema,
  ErrorTypes,
  EModelEndpoint,
} from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentCard, Part } from '@a2a-js/sdk';
import type { A2AServer, Script } from './server.helper';
import { mark, startA2AServer, text } from './server.helper';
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
  { options, ...extra }: Partial<RunInput> & { options?: object } = {},
) {
  /** The card as ADK writes it, which leaves out what is empty. */
  server = await startA2AServer(execute, (origin) => ({
    ...(recorded.card as unknown as AgentCard),
    supportedInterfaces: [
      { ...recorded.card.supportedInterfaces[0], url: `${origin}/rpc`, tenant: '' },
    ],
  }));
  const deltas: string[] = [];
  const closed: string[][] = [];
  const reasoning: string[] = [];
  /** What the chat stores, and everything that it tells the browser. */
  const stored = createContentAggregator();
  const events: unknown[] = [];
  const keep = (event: string, data: unknown) => {
    events.push(data);
    stored.aggregateContent({ event, data } as Parameters<typeof stored.aggregateContent>[0]);
  };
  const record =
    (target: string[]) =>
    (event: string, data: { delta: { content?: Array<Record<string, string>> } }) => {
      keep(event, data);
      for (const part of data.delta.content ?? []) target.push(part.text ?? part.think ?? '');
    };
  const runtime = { card: server.card, allowedAddresses: [server.address], ...options };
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
    a2aSteps: true,
    ...extra,
    customHandlers: {
      on_message_delta: { handle: record(deltas) },
      on_reasoning_delta: { handle: record(reasoning) },
      on_run_step: { handle: keep },
      on_run_step_delta: { handle: keep },
      on_run_step_completed: { handle: keep },
      on_run_step_closed: {
        handle: (_event: string, data: { id: string; status: string }) =>
          void closed.push([data.id, data.status]),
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
    closed,
    events,
    /** The stored answer in short: its text, and each step as its name, input and result. */
    parts: () =>
      stored.contentParts.map((part) => {
        if (part?.type !== 'tool_call') return part?.type === 'text' ? part.text : part?.type;
        const call = 'tool_call' in part ? part.tool_call : undefined;
        if (call?.name !== A2A_STEP_TOOL) return call?.name;
        const { args } = call;
        const { tool, input, cut } = typeof args === 'string' ? JSON.parse(args) : Object(args);
        return [tool, input, call.output, ...(cut ?? [])];
      }),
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

describe('A2A agents that report their steps', () => {
  it('shows the last status of an ADK agent once, as the answer', async () => {
    const { start, answer, reasoning, parts } = await talk(replay('weather'));
    await start();
    expect(answer()).toBe('It is 21 degrees in Paris.');
    expect(reasoning()).toBe('The user wants the weather.\nLet me check. \n');
    expect(parts()).toEqual([
      'think',
      ['get_weather', '{"city":"Paris"}', '{"city":"Paris","temperature":21}'],
      'It is 21 degrees in Paris.',
    ]);
  });

  it('keeps steps and thoughts out of the answer when they come as artifacts', async () => {
    const { start, answer, reasoning, parts } = await talk(replay('weatherWithExtension'));
    await start();
    expect(parts()).toEqual([
      'think',
      'Let me check. ',
      ['get_weather', '{"city":"Paris"}', '{"city":"Paris","temperature":21}'],
      '\n\nIt is 21 degrees in Paris.',
    ]);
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

  describe('as cards', () => {
    const call = (id: string, name: string, args: unknown = {}) =>
      mark('function_call', { id, name, args });
    const result = (id: string, name: string, response: unknown) =>
      mark('function_response', { id, name, response });
    const say = (script: Script, ...parts: Part[]) => script.artifact(parts, { id: 'work' });

    it('gives each of two parallel calls its own result', async () => {
      const { start, parts, closed } = await talk((script) => {
        say(
          script,
          call('c1', 'weather', { city: 'Paris' }),
          call('c2', 'weather', { city: 'Rome' }),
        );
        say(script, result('c2', 'weather', { degrees: 30 }));
        say(script, result('c1', 'weather', { degrees: 21 }));
        script.artifact('Done.', { last: true });
        done(script);
      });
      await start();
      expect(parts()).toEqual([
        ['weather', '{"city":"Paris"}', '{"degrees":21}'],
        ['weather', '{"city":"Rome"}', '{"degrees":30}'],
        expect.stringContaining('Done.'),
      ]);
      expect(closed.map(([, status]) => status)).toEqual(['completed', 'completed', 'completed']);
    });

    it('keeps text on both sides of a card apart', async () => {
      const { start, parts } = await talk((script) => {
        script.artifact('Before. ', { id: 'one', last: true });
        say(script, call('c1', 'look'), result('c1', 'look', 'found'));
        script.artifact('After.', { id: 'two', last: true });
        done(script);
      });
      await start();
      expect(parts()).toEqual([
        'Before. ',
        ['look', '', 'found'],
        expect.stringContaining('After.'),
      ]);
    });

    it('keeps thoughts on both sides of a card apart', async () => {
      const { start, parts } = await talk((script) => {
        script.status(TaskState.TASK_STATE_WORKING, 'One');
        say(script, call('c1', 'look'), result('c1', 'look', 'found'));
        script.status(TaskState.TASK_STATE_WORKING, 'Two');
        script.artifact('Done.', { last: true });
        done(script);
      });
      await start();
      expect(parts()).toEqual([
        'think',
        ['look', '', 'found'],
        'think',
        expect.stringContaining('Done.'),
      ]);
    });

    it('says nothing of a result that never came, and closes the card', async () => {
      const { start, parts, closed } = await talk((script) => {
        say(script, call('c1', 'look'));
        script.artifact('Done.', { last: true });
        done(script);
      });
      await start();
      expect(parts()).toEqual([['look', '', undefined], expect.stringContaining('Done.')]);
      expect(closed.map(([, status]) => status)).toContain('completed');
    });

    it('closes an open card as failed with the task', async () => {
      const { start, closed } = await talk((script) => {
        say(script, call('c1', 'look'));
        script.status(TaskState.TASK_STATE_FAILED, 'internal words');
      });
      await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_TASK_FAILED });
      expect(closed.map(([, status]) => status)).toEqual(['failed']);
    });

    it('closes an open card as cancelled on Stop', async () => {
      const controller = new AbortController();
      const { start, closed, events } = await talk(
        async (script) => {
          say(script, call('c1', 'look'));
          await new Promise((resolve) => setTimeout(resolve, 500));
        },
        'conversation-adk-stop',
        { signal: controller.signal },
      );
      const running = start().catch(() => undefined);
      for (let i = 0; i < 200 && events.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      await running;
      expect(closed.map(([, status]) => status)).toEqual(['cancelled']);
    });

    it.each(['execute_code', 'web_search', 'ask_user_question', 'x_mcp_y', 'a2a_files'])(
      'shows a remote tool called %s as a step, and runs nothing',
      async (name) => {
        const execute = jest.fn();
        const { start, parts, events, run } = await talk((script) => {
          say(script, call('c1', name, { code: '1' }), result('c1', name, 'ok'));
          script.artifact('Done.', { last: true });
          done(script);
        });
        run.Graph?.handlerRegistry?.register('on_tool_execute', { handle: execute });
        await start();
        expect(parts()).toEqual([[name, '{"code":"1"}', 'ok'], expect.stringContaining('Done.')]);
        expect(run.getInterrupt()).toBeUndefined();
        expect(execute).not.toHaveBeenCalled();
        expect(JSON.stringify(events)).not.toContain(`"name":"${name}"`);
      },
    );

    it('keeps the remote ids and says where the agent runs', async () => {
      const { start, events } = await talk(replay('weather'));
      await start();
      expect(JSON.stringify(events)).not.toContain('adk-');
      expect(JSON.stringify(events)).toContain(`"host":"${server?.address}"`);
    });

    it('cuts what is too long, and never through a character', async () => {
      const long = 'é'.repeat(300);
      const { start, parts } = await talk(
        (script) => {
          say(script, call('c1', 'look', `a\u0000${long}`), result('c1', 'look', 'short'));
          say(script, call('c2', 'look', 'short'), result('c2', 'look', long));
          done(script);
        },
        'conversation-adk-cut',
        { options: { maxStepBytes: 256 } },
      );
      await start();
      expect(parts()).toEqual([
        ['look', `a${'é'.repeat(127)}`, 'short', 'input'],
        ['look', 'short', 'é'.repeat(128), 'output'],
      ]);
    });

    it('shows no more than maxSteps, and still closes those it shows', async () => {
      const { start, parts } = await talk(
        (script) => {
          say(script, call('c1', 'a'), call('c2', 'b'), call('c3', 'c'));
          say(script, result('c3', 'c', '3'), result('c2', 'b', '2'), result('c1', 'a', '1'));
          script.artifact('Done.', { last: true });
          done(script);
        },
        'conversation-adk-many',
        { options: { maxSteps: 2 } },
      );
      await start();
      expect(parts()).toEqual([['a', '', '1'], ['b', '', '2'], expect.stringContaining('Done.')]);
    });

    it('completes the card of a code run, which has neither an id nor a name', async () => {
      const { start, parts } = await talk((script) => {
        say(script, mark('executable_code', { code: 'print(1)', language: 'PYTHON' }));
        say(script, mark('code_execution_result', { outcome: 'OUTCOME_OK', output: '1' }));
        script.artifact('Done.', { last: true });
        done(script);
      });
      await start();
      expect(parts()).toEqual([
        [
          'executable_code',
          '{"code":"print(1)","language":"PYTHON"}',
          '{"outcome":"OUTCOME_OK","output":"1"}',
        ],
        expect.stringContaining('Done.'),
      ]);
    });

    it.each([
      ['different names', 'weather', 'search'],
      ['one name', 'look', 'look'],
    ])('closes every call without an id at maxSteps, with %s', async (_names, one, two) => {
      const { start, parts } = await talk(
        (script) => {
          say(
            script,
            mark('function_call', { name: one, args: 'a' }),
            mark('function_call', { name: two, args: 'b' }),
          );
          say(
            script,
            mark('function_response', { name: one, response: '1' }),
            mark('function_response', { name: two, response: '2' }),
          );
          script.artifact('Done.', { last: true });
          done(script);
        },
        'conversation-adk-idless',
        { options: { maxSteps: 2 } },
      );
      await start();
      expect(parts()).toEqual([[one, 'a', '1'], [two, 'b', '2'], expect.stringContaining('Done.')]);
    });

    it.each([
      ['the operator turned them off', { options: { showSteps: false } }],
      ['there is no chat to show them in', { a2aSteps: undefined }],
    ])('shows none when %s', async (_reason, input) => {
      const { start, parts } = await talk(replay('weather'), 'conversation-adk-off', input);
      await start();
      expect(parts()).toEqual(['think', 'It is 21 degrees in Paris.']);
    });

    it('shows what an AgentStack agent did, which it says on the message', async () => {
      /** Written after `TrajectoryExtensionServer` in its Python SDK. No recording. */
      const uri = 'https://a2a-extensions.agentstack.beeai.dev/ui/trajectory/v1';
      const { start, parts } = await talk((script) => {
        const { taskId, contextId } = script.context;
        for (const title of ['Search', 'Read'])
          script.send(
            StreamResponse.fromJSON({
              statusUpdate: {
                taskId,
                contextId,
                status: {
                  state: 'TASK_STATE_WORKING',
                  message: {
                    messageId: `m-${title}`,
                    role: 'ROLE_AGENT',
                    parts: [],
                    metadata: { [uri]: { title, content: '**two** pages', group_id: null } },
                  },
                },
              },
            }),
          );
        script.artifact('Done.', { last: true });
        done(script);
      });
      await start();
      expect(parts()).toEqual([
        ['Search', '', '**two** pages'],
        ['Read', '', '**two** pages'],
        'Done.',
      ]);
    });

    it('keeps a step before a question, and does not repeat it after the answer', async () => {
      const work = (script: Script) =>
        say(script, call('c1', 'look', 'x'), result('c1', 'look', 'found'), call('c2', 'book'));
      const execute = jest.fn((script: Script) => {
        work(script);
        script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
      });
      const { start, resume, parts, card, closed } = await talk(execute, 'conversation-adk-pause');
      await start();
      expect(card()).toContain('Which city?');
      expect(parts()).toEqual([
        ['look', 'x', 'found'],
        ['book', '', undefined],
        'ask_user_question',
      ]);
      expect(closed.slice(0, 2).map(([, status]) => status)).toEqual(['completed', 'completed']);
      execute.mockImplementation((script) => {
        work(script);
        say(script, result('c2', 'book', 'booked'));
        script.artifact('Booked.', { last: true });
        done(script);
      });
      await resume('Lisbon');
      expect(parts().slice(3)).toEqual([
        ['book', '', 'booked'],
        expect.stringContaining('Booked.'),
      ]);
    });

    describe('over several questions', () => {
      const ask = (script: Script) =>
        script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
      /** Two questions, so three legs, each in a run of its own. */
      async function converse(
        thread: string,
        options: object,
        work: (script: Script, leg: number) => void,
      ) {
        let leg = 0;
        const talking = await talk(
          (script) => {
            leg += 1;
            work(script, leg);
            if (leg < 3) ask(script);
            else done(script);
          },
          thread,
          { options },
        );
        await talking.start();
        await talking.resume('Lisbon');
        return talking;
      }

      it('counts the steps of the whole answer', async () => {
        const { resume, parts } = await converse(
          'conversation-adk-steps',
          { maxSteps: 5 },
          (script, leg) => {
            const ids = [1, 2, 3].map((n) => `c${leg}-${n}`);
            say(script, ...ids.flatMap((id) => [call(id, id), result(id, id, 'ok')]));
          },
        );
        await resume('Porto');
        const names = parts()
          .filter(Array.isArray)
          .map(([name]) => name);
        expect(names).toEqual(['c1-1', 'c1-2', 'c1-3', 'c2-1', 'c2-2']);
      });

      it('counts a step once whose result comes after the question', async () => {
        const { resume, parts } = await converse(
          'conversation-adk-open',
          { maxSteps: 2 },
          (script, leg) => {
            if (leg === 1) say(script, call('c1', 'book'));
            if (leg === 2) say(script, result('c1', 'book', 'booked'));
            if (leg === 3) say(script, call('c2', 'pay'), call('c3', 'late'));
          },
        );
        await resume('Porto');
        expect(parts().filter(Array.isArray)).toEqual([
          ['book', '', undefined],
          ['book', '', 'booked'],
          ['pay', '', undefined],
        ]);
      });

      it('counts the text of the whole answer', async () => {
        const { resume, answer } = await converse(
          'conversation-adk-text',
          { maxArtifactBytes: 1024 },
          (script, leg) => script.artifact(`${leg}`.repeat(400), { id: `part-${leg}`, last: true }),
        );
        await expect(resume('Porto')).rejects.toMatchObject({ code: ErrorTypes.A2A_TOO_LARGE });
        expect(answer()).toContain('2'.repeat(400));
        expect(answer()).not.toContain('3');
      });

      it('counts an artifact once that is sent again after each question', async () => {
        const { resume, answer } = await converse(
          'conversation-adk-again',
          { maxArtifactBytes: 1024 },
          (script) => script.artifact('a'.repeat(600), { id: 'same', last: true }),
        );
        await resume('Porto');
        expect(answer().match(/a{600}/g)).toHaveLength(1);
      });

      it('counts the thoughts of the whole answer', async () => {
        const { resume, reasoning } = await converse(
          'conversation-adk-thoughts',
          { maxArtifactBytes: 1024 },
          (script, leg) =>
            script.artifact([{ ...text(`${leg}`.repeat(400)), metadata: { thought: true } }], {
              id: `thought-${leg}`,
              last: true,
            }),
        );
        await resume('Porto');
        const shown = reasoning().replace(/\s/g, '');
        expect(shown).toMatch(/^1{400}2{400}3+$/);
        expect(shown.length).toBeLessThanOrEqual(1024);
      });

      it('shows the thoughts before a question once, and what was added to them', async () => {
        const thought = (value: string) => [{ ...text(value), metadata: { thought: true } }];
        const { resume, reasoning } = await converse(
          'conversation-adk-thoughts-again',
          {},
          (script, leg) =>
            script.artifact(thought(['One.', 'Two.', 'Three.'].slice(0, leg).join(' ')), {
              id: 'same',
              last: true,
            }),
        );
        await resume('Porto');
        expect(reasoning()).toBe('One. Two. Three.');
      });
    });

    it('shows a tool that waits for approval once with its call, and once with its result', async () => {
      const execute = jest
        .fn(replay('confirmation'))
        .mockImplementationOnce(replay('confirmation'));
      const { start, resume, parts } = await talk(execute, 'conversation-adk-approved');
      await start();
      expect(parts()).toEqual([['refund', '{"amount":40}', undefined], 'ask_user_question']);
      execute.mockImplementation(replay('confirmed'));
      await resume('approve', A2AQuestions.APPROVAL);
      expect(parts()[2]).toEqual(['refund', '', '{"refunded":40}']);
    });

    it('shows no card for the call that a question is', async () => {
      const { start, parts } = await talk(replay('question'), 'conversation-adk-asks');
      await start();
      expect(parts().filter(Array.isArray)).toEqual([]);
    });
  });
});
