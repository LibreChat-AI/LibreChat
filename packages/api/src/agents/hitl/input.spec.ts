import type { Agents, ToolInputForm } from 'librechat-data-provider';
import {
  attachToolInputs,
  stampToolInputs,
  getToolInputTexts,
  readAnsweredInputs,
  resolveToolInputResume,
  appendResolvedToolInputs,
  parseResolvedToolInputs,
} from './input';
import { mayToolsAsk } from './asking';

const form: ToolInputForm = {
  server: 'calendar',
  questions: [
    {
      key: 'day',
      kind: 'form',
      message: 'Which day?',
      fields: [{ name: 'day', label: 'Day', kind: 'text', required: true }],
    },
  ],
};
const answer = { replies: { day: { action: 'accept' as const, content: { day: 'Friday' } } } };

const payload = (...ids: string[]): Agents.ToolInputInterruptPayload => ({
  type: 'tool_input',
  id: 'pause',
  requests: ids.map((id) => ({
    tool_call_id: id,
    name: 'book_mcp_calendar',
    arguments: {},
    request: form,
    round: 1,
  })),
});
const action = (actionId: string, ...ids: string[]) =>
  ({ actionId, payload: payload(...ids) }) as Agents.PendingAction;

describe('resolveToolInputResume', () => {
  it('needs one valid answer for each waiting call', () => {
    expect(resolveToolInputResume(payload('a', 'b'), { a: answer, b: answer })).toEqual({
      resumeValue: { type: 'tool_input', id: 'pause', answers: { a: answer, b: answer } },
    });
    expect(resolveToolInputResume(payload('a', 'b'), { a: answer })).toMatchObject({
      status: 400,
      invalid: ['b'],
    });
    expect(
      resolveToolInputResume(payload('a'), { a: { replies: { day: { action: 'accept' } } } }),
    ).toMatchObject({ status: 400, invalid: ['a'] });
    expect(resolveToolInputResume(payload('a'), { a: answer, z: answer })).toMatchObject({
      status: 400,
    });
    for (const inputs of [undefined, null, 'yes', [answer]]) {
      expect(resolveToolInputResume(payload('a'), inputs)).toMatchObject({ status: 400 });
    }
  });
});

describe('the records of answered questions', () => {
  it('hold each round of a call once, survive storage, and are put on their call', () => {
    const first = appendResolvedToolInputs(undefined, action('one', 'a'), { a: answer });
    const repeated = appendResolvedToolInputs(first, action('one', 'a'), { a: answer });
    const second = appendResolvedToolInputs(repeated, action('two', 'a', 'b'), {
      a: answer,
      b: answer,
    });
    const stored = parseResolvedToolInputs(JSON.stringify(second));
    expect(stored).toEqual(second);
    const content = ['a', 'b', 'c'].map((id) => ({
      type: 'tool_call',
      tool_call: { id, name: 'book_mcp_calendar' },
    }));
    const before = structuredClone(content);
    const shown = attachToolInputs(content, { resolvedToolInputs: stored });
    const record = (actionId: string) => ({ actionId, form, answer });
    expect(shown.map(({ tool_call }) => tool_call)).toEqual([
      { ...content[0].tool_call, inputs: [record('one'), record('two')] },
      { ...content[1].tool_call, inputs: [record('two')] },
      content[2].tool_call,
    ]);
    expect(content).toEqual(before);
    expect(attachToolInputs(shown, { resolvedToolInputs: stored })).toEqual(shown);
    stampToolInputs(content as never, { resolvedToolInputs: stored });
    expect(content).toEqual(shown);
  });

  it('are put on the calls of subagents, at any depth', () => {
    const stored = appendResolvedToolInputs(undefined, action('one', 'deep'), { deep: answer });
    const wrap = (id: string, ...subagent_content: object[]) => ({
      type: 'tool_call',
      tool_call: { id, name: 'subagent', subagent_content },
    });
    const asked = { type: 'tool_call', tool_call: { id: 'deep', name: 'book_mcp_calendar' } };
    const other = wrap('other', { type: 'text', text: 'hello' });
    const content = [wrap('outer', wrap('inner', asked)), other];
    const before = structuredClone(content);
    const shown = attachToolInputs(content, { resolvedToolInputs: stored });
    const inputs = [{ actionId: 'one', form, answer }];
    const named = { ...asked, tool_call: { ...asked.tool_call, inputs } };
    expect(shown).toEqual([wrap('outer', wrap('inner', named)), other]);
    expect(shown[1]).toBe(other);
    expect(content).toEqual(before);
  });

  it('are left out when what is stored cannot be read', () => {
    for (const raw of [undefined, '', '{', '{}', '[]', '[{"toolCallId":"a"}]', '[null]']) {
      expect(parseResolvedToolInputs(raw)).toBeUndefined();
    }
  });

  it('are not made from a pause of another kind', () => {
    const other = { actionId: 'one', payload: { type: 'tool_approval' } } as Agents.PendingAction;
    expect(appendResolvedToolInputs(undefined, other, { a: answer })).toBeUndefined();
  });

  it('ignore inherited prototype keys when reading answers', () => {
    expect(readAnsweredInputs(action('one', 'toString'), {})).toEqual([]);
    expect(appendResolvedToolInputs(undefined, action('one', 'toString'), {})).toBeUndefined();
  });
});

it('finds every text of submitted answers, also of ones that are not valid', () => {
  const inputs = {
    a: {
      replies: { day: { action: 'accept', content: { day: 'Friday', rooms: ['one', 'two'] } } },
    },
  };
  expect(getToolInputTexts(inputs)).toEqual(expect.arrayContaining(['Friday', 'one', 'two']));
  expect(getToolInputTexts(undefined)).toEqual([]);
});

describe('mayToolsAsk', () => {
  const req = { body: {} } as Parameters<typeof mayToolsAsk>[0];
  const config = (protocol: 'auto' | 'legacy', maxRounds?: number) =>
    ({
      mcpConfig: { calendar: { type: 'streamable-http', url: 'https://a.example', protocol } },
      ...(maxRounds != null && { mcpSettings: { questions: { maxRounds } } }),
    }) as unknown as Parameters<typeof mayToolsAsk>[2];
  const agent = (name: string) => ({ tools: [name] }) as Parameters<typeof mayToolsAsk>[1][number];
  const asks = agent('book_mcp_calendar');

  it('only holds for a run with a tool of a server that can end a call with a question', () => {
    expect(mayToolsAsk(req, [null, asks], config('auto'))).toBe(true);
    expect(mayToolsAsk(req, [asks], config('legacy'))).toBe(false);
    expect(mayToolsAsk(req, [agent('book_mcp_other')], config('auto'))).toBe(false);
    expect(mayToolsAsk(req, [asks], config('auto', 0))).toBe(false);
    expect(mayToolsAsk(req, [asks], undefined)).toBe(false);
  });

  it('also holds when only a subagent has such a tool, loaded or not', () => {
    const below = { tools: ['book_mcp_calendar'] };
    for (const agent of [
      { subagentAgentConfigs: [below] },
      { subagentAgentConfigs: [{ lazySubagentConfigs: [below] }] },
      { subagentGraphConfigs: [{ memberConfigs: [below] }] },
    ]) {
      const agents = [agent] as Parameters<typeof mayToolsAsk>[1];
      expect(mayToolsAsk(req, agents, config('auto'))).toBe(true);
      expect(mayToolsAsk(req, agents, config('legacy'))).toBe(false);
    }
  });

  it('holds for a run that goes on with an answer, whatever the settings say by then', () => {
    const resume = { type: 'tool_input', id: 'pause', answers: {} };
    expect(mayToolsAsk(req, [asks], config('legacy'), resume)).toBe(true);
  });
});
