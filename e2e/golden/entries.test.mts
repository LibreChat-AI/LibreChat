import type { Case, Seen } from './harness.mts';
import { golden as record, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * The same agent and the same questions through each entry point, for what the others' own files
 * do not compare. An `Ask` puts one question in the conversation of those before it.
 */
const harness = setup();
const chat = new Chat(harness);
const remote = new Remote(harness);

type Ask = (agent: string, question: string) => Promise<Seen>;

function entries(): Record<string, () => Ask> {
  return {
    chat: () => {
      let conversation = '';
      return async (agent, question) => {
        const place: Json = conversation
          ? {
              conversationId: conversation,
              parentMessageId: (await chat.last(conversation)).reply,
            }
          : {};
        const { started, seen } = await chat.run(chat.turn(agent, question, place));
        conversation = started.conversation;
        return seen;
      };
    },
    completions: () => {
      const messages: Json[] = [];
      return async (agent, question) => {
        messages.push({ role: 'user', content: question });
        const answer = await remote.post('completions', { model: agent, messages });
        messages.push({ role: 'assistant', content: content(answer) });
        return { answer };
      };
    },
    responses: () => {
      let previous: Json = {};
      return async (agent, question) => {
        const body = ask('responses', agent, question, { store: true, ...previous });
        const answer = await remote.post('responses', body);
        previous = { previous_response_id: at(answer.body, 'id') };
        return { answer };
      };
    },
  };
}

function content(answer: Reply): unknown {
  return at(answer.body, 'choices', 0, 'message', 'content') ?? '';
}

for (const [entry, begin] of Object.entries(entries())) {
  const golden = (name: string, run: (current: Case, put: Ask) => Promise<Seen>) =>
    record(harness, `entries/${name}-${entry}`, (current) => run(current, begin()), {
      done: () => chat.idle(),
    });

  golden('linked-prompt', async (run, put) => {
    const { token } = harness.owner;
    const made = await harness.client.expect('/api/prompts', {
      token,
      body: {
        prompt: { prompt: 'Answer in rhyme.', type: 'text' },
        group: { name: `Golden ${entry}` },
      },
    });
    const promptGroupId = text(made, 'prompt', 'groupId');
    const agent = await run.agent('main', {
      instructionsPrompt: {
        source: 'native',
        groupId: promptGroupId,
        selection: { type: 'production' },
      },
    });
    run.script('main', { text: ['Hi, oh my'] });
    const seen = await put(agent, 'Hi');
    const group = await harness.client.expect(`/api/prompts/groups/${promptGroupId}`, { token });
    return { seen, counted: at(group, 'numberOfGenerations') };
  });

  golden('tool-in-an-earlier-turn', async (run, put) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    const tools = [{ name: 'echo_mcp_plain', args: { value: 'one' } }];
    run.script('main', { tools, reasoning: 'A tool helps.' }, { text: ['Done'] });
    run.script('main', { text: ['It said one'] });
    await put(agent, 'Use the tool');
    return { second: await put(agent, 'What did it say?') };
  });

  golden('skill-in-an-earlier-turn', async (run, put) => {
    const skill = await harness.client.expect('/api/skills', {
      token: harness.owner.token,
      body: {
        name: `golden-${entry}`,
        description: 'How to greet',
        body: '# Greeting\n\nAlways greet twice.',
      },
    });
    const agent = await run.agent('main', {
      skills_enabled: true,
      skills: [text(skill, '_id')],
    });
    const tools = [{ name: 'skill', args: { skillName: `golden-${entry}` } }];
    run.script('main', { tools }, { text: ['Hi, hi'] }, { text: ['Bye, bye'] });
    await put(agent, 'Greet me');
    return { second: await put(agent, 'And goodbye?') };
  });

  golden('tool-that-outlives-the-run', async (run, put) => {
    const agent = await run.agent('main', {
      tools: ['echo_mcp_plain'],
      tool_options: { echo_mcp_plain: { run_in_background: true } },
    });
    const args = { value: 'one', run_in_background: true };
    run.script('main', { tools: [{ name: 'echo_mcp_plain', args }] }, { text: ['It runs'] });
    if (entry === 'chat') run.script('main', { text: ['It has finished'] });
    /* The API offers no tool in the background, so its run waits for this one. */
    if (entry !== 'chat') return put(agent, 'Use the tool');
    const hold = new Gate();
    harness.mcp.holdTool = hold;
    const seen = await put(agent, 'Use the tool');
    hold.open();
    await harness.timeline.reached('provider', 'golden-main', 3);
    return seen;
  });

  golden('subagents-that-share-files', async (run, put) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child], shareFiles: true },
    });
    if (entry === 'chat') run.script('main', { text: ['Done'] });
    return put(agent, 'Delegate');
  });
}
