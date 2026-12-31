import { createContentAggregator } from '@librechat/agents';
import { Constants, ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts, Agents } from 'librechat-data-provider';
import type { SubagentActivityUpdateEvent } from './subagentActivity';
import type { SubagentBuffer } from './aggregation';
import {
  stampSkillId,
  locateToolInputs,
  collectFinished,
  attachSubagentContent,
  feedSubagentAggregator,
  restoreSubagentContent,
} from './aggregation';

type Call = {
  id: string;
  name: string;
  subagentIdentity?: SubagentBuffer['subagentIdentity'];
  subagent_content?: TMessageContentParts[];
};

const call = (id: string, name: string = Constants.SUBAGENT) =>
  ({ type: ContentTypes.TOOL_CALL, tool_call: { id, name } }) as unknown as TMessageContentParts;
const text = (value: string) =>
  ({ type: ContentTypes.TEXT, text: value }) as unknown as TMessageContentParts;
const callOf = (part: TMessageContentParts | undefined) =>
  (part as unknown as { tool_call: Call }).tool_call;
const buffer = (
  parts: (TMessageContentParts | undefined)[],
  subagentAgentId?: string,
): SubagentBuffer => ({
  contentParts: parts as SubagentBuffer['contentParts'],
  ...(subagentAgentId && { subagentIdentity: { subagentKind: 'agent', subagentAgentId } }),
});

describe('attachSubagentContent', () => {
  it('attaches a child to the call that started it and leaves other calls alone', () => {
    const content = [call('other'), call('outer'), call('outer', 'calculator')];
    const buffers = new Map([['outer', buffer([text('child answer')], 'agent_child')]]);

    attachSubagentContent(content, buffers);

    expect(callOf(content[0]).subagent_content).toBeUndefined();
    expect(callOf(content[1])).toMatchObject({
      subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_child' },
      subagent_content: [text('child answer')],
    });
    expect(callOf(content[2]).subagent_content).toBeUndefined();
    expect(buffers.size).toBe(0);
  });

  it('attaches a child to a call made from inside another child, at any depth', () => {
    const content = [call('outer')];
    const buffers = new Map([
      ['deepest', buffer([text('grandchild answer')], 'agent_grandchild')],
      ['inner', buffer([call('deepest'), text('child answer')], 'agent_child')],
      ['outer', buffer([call('inner'), text('copy answer')], 'agent_parent')],
    ]);

    attachSubagentContent(content, buffers);

    const inner = callOf(callOf(content[0]).subagent_content?.[0]);
    expect(inner.subagentIdentity).toEqual({
      subagentKind: 'agent',
      subagentAgentId: 'agent_child',
    });
    const deepest = callOf(inner.subagent_content?.[0]);
    expect(deepest).toMatchObject({
      subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_grandchild' },
      subagent_content: [text('grandchild answer')],
    });
    expect(buffers.size).toBe(0);
  });

  it('keeps identity for a child that produced no content and drops the holes of one that did', () => {
    const content = [call('silent'), call('sparse')];
    const buffers = new Map([
      ['silent', buffer([], 'agent_silent')],
      ['sparse', buffer([undefined, text('kept'), undefined])],
    ]);

    attachSubagentContent(content, buffers);

    expect(callOf(content[0]).subagentIdentity?.subagentAgentId).toBe('agent_silent');
    expect(callOf(content[0]).subagent_content).toBeUndefined();
    expect(callOf(content[1]).subagent_content).toEqual([text('kept')]);
  });

  it('goes on after a pause with what the child had done, at any depth', () => {
    const asked = { id: 'ask', name: 'ask_user_question', args: '"Day?"', output: 'Monday' };
    const part = (tool_call: object) =>
      ({ type: ContentTypes.TOOL_CALL, tool_call }) as unknown as TMessageContentParts;
    const inner = { ...callOf(call('inner')), subagent_content: [text('looked'), part(asked)] };
    const outer = { ...callOf(call('outer')), subagent_content: [text('started'), part(inner)] };
    const content = [part(outer)];
    const buffers = new Map([
      ['inner', buffer([part({ id: 'ask', name: 'ask_user_question', args: '' }), text('booked')])],
      ['outer', buffer([part({ ...callOf(call('inner')), output: 'booked' }), text('done')])],
    ]);

    attachSubagentContent(content, buffers);

    expect(callOf(content[0]).subagent_content).toEqual([
      text('started'),
      part({
        ...callOf(call('inner')),
        output: 'booked',
        subagent_content: [text('looked'), part(asked), text('booked')],
      }),
      text('done'),
    ]);
    attachSubagentContent(content, new Map([['inner', buffer([text('later')])]]));
    const [, below] = callOf(content[0]).subagent_content ?? [];
    expect(callOf(below).subagent_content).toHaveLength(4);
  });

  it('takes the activity from before a pause when the result has replaced the call', () => {
    const paused = [call('done'), call('open')];
    const buffers = new Map([
      ['done', buffer([text('all of it')], 'agent_done')],
      ['open', buffer([text('looked')], 'agent_open')],
    ]);
    attachSubagentContent(paused, buffers);
    const content = [call('done'), call('open')];

    attachSubagentContent(
      content,
      new Map([['open', buffer([text('booked')])]]),
      undefined,
      paused,
    );

    expect(content.map((part) => callOf(part))).toEqual([
      expect.objectContaining({
        subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_done' },
        subagent_content: [text('all of it')],
      }),
      expect.objectContaining({
        subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_open' },
        subagent_content: [text('looked'), text('booked')],
      }),
    ]);
  });

  it('keeps a call that was open at a pause and finished in the run that went on', () => {
    const asked = { id: 'ask', name: 'ask_user_question', args: '"Day?"', output: 'Monday' };
    const child: SubagentBuffer & ReturnType<typeof createContentAggregator> =
      createContentAggregator();
    const feed = (phase: SubagentActivityUpdateEvent['phase'], data: unknown) =>
      feedSubagentAggregator(child, { phase, data } as SubagentActivityUpdateEvent, () => {});
    feed('run_step_completed', { result: { id: 'before', index: 0, tool_call: asked } });
    feed('run_step', {
      id: 'after',
      index: 2,
      type: 'message_creation',
      stepDetails: { type: 'message_creation', message_creation: { message_id: 'm' } },
    });
    feed('message_delta', { id: 'after', delta: { content: [text('booked')] } });
    const content = [call('outer')];

    attachSubagentContent(content, new Map([['outer', child]]));

    expect(callOf(content[0]).subagent_content).toEqual([
      { type: ContentTypes.TOOL_CALL, tool_call: asked },
      expect.objectContaining({ type: ContentTypes.TEXT, text: 'booked' }),
    ]);
  });

  it('attaches a buffer once when a transcript names its own call, and drops what has no call', () => {
    const content = [call('outer')];
    const buffers = new Map([
      ['outer', buffer([call('outer'), text('answer')], 'agent_parent')],
      ['orphan', buffer([text('nobody called me')])],
    ]);

    attachSubagentContent(content, buffers);

    const repeated = callOf(callOf(content[0]).subagent_content?.[0]);
    expect(repeated.subagent_content).toBeUndefined();
    expect(buffers.size).toBe(0);
  });

  it('reports a child it could not attach and goes on to the next', () => {
    const content = [call('broken'), call('fine')];
    const broken = {
      get contentParts(): SubagentBuffer['contentParts'] {
        throw new Error('unreadable');
      },
    } as SubagentBuffer;
    const buffers = new Map([
      ['broken', broken],
      ['fine', buffer([text('answer')])],
    ]);
    const failed: string[] = [];

    attachSubagentContent(content, buffers, (id) => failed.push(id));

    expect(failed).toEqual(['broken']);
    expect(callOf(content[1]).subagent_content).toEqual([text('answer')]);
  });

  it('does nothing without content or buffers', () => {
    const buffers = new Map([['outer', buffer([text('answer')])]]);
    attachSubagentContent(undefined, buffers);
    expect(buffers.size).toBe(1);
    expect(() => attachSubagentContent([call('outer')], undefined)).not.toThrow();
  });
});

describe('collectFinished', () => {
  const done = (id: string, extra: object, name: string = Constants.SUBAGENT) =>
    ({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id, name, args: '{}', progress: 1, ...extra },
    }) as unknown as TMessageContentParts;

  it('returns the text and the finished calls in order, and changes nothing', () => {
    const content = [
      undefined,
      text('First'),
      done('tool', { output: 'result' }, 'calculator'),
      done('open', {}),
      done('outer', { args: { description: 'Look' }, output: 'child answer' }),
      done('quiet', { output: '' }),
      text(''),
      text('Second'),
      done('broken', { output: 'Error processing tool: gone' }),
    ];
    const buffers = new Map([
      ['outer', buffer([call('inner'), text('child answer')], 'agent_child')],
      ['inner', buffer([text('grandchild answer')], 'agent_grandchild')],
    ]);
    const before = structuredClone([content, [...buffers]]);

    const parts = collectFinished(content, buffers);

    const finished = (id: string, output: string, extra: object = {}) => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id,
        output,
        args: '{}',
        name: Constants.SUBAGENT,
        runStepStatus: 'completed',
        ...extra,
      },
    });
    const outer = parts.flatMap((part) => (part.type === 'tool_call' ? [part.tool_call] : []))[1];
    expect(parts).toEqual([
      text('First'),
      finished('tool', 'result', { name: 'calculator' }),
      { type: ContentTypes.TOOL_CALL, tool_call: outer },
      finished('quiet', ''),
      text('Second'),
      finished('broken', 'Error processing tool: gone', { runStepStatus: 'failed' }),
    ]);
    expect(outer).toEqual({
      id: 'outer',
      name: Constants.SUBAGENT,
      args: '{"description":"Look"}',
      output: 'child answer',
      runStepStatus: 'completed',
      subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_child' },
      subagent_content: [expect.anything(), text('child answer')],
    });
    expect(callOf(outer.subagent_content?.[0]).subagent_content).toEqual([
      text('grandchild answer'),
    ]);
    expect([content, [...buffers]]).toEqual(before);
  });
});

describe('restoreSubagentContent', () => {
  const answer = { messageId: 'answer', conversationId: 'chat', user: 'user' };
  const withChild = (id: string, ...parts: TMessageContentParts[]) => {
    const part = call(id);
    attachSubagentContent([part], new Map([[id, buffer(parts, `agent_${id}`)]]));
    return part;
  };

  it('puts the saved activity on the calls that lack it, and changes nothing else', async () => {
    const saved = [
      withChild('one', withChild('nested', text('deep'))),
      withChild('two', text('old')),
    ];
    const getMessages = jest.fn().mockResolvedValue([{ content: saved }]);
    const state = {
      runSteps: ['step'],
      aggregatedContent: [text('Hi'), undefined, call('one'), withChild('two', text('live'))],
    };
    const before = structuredClone(state);

    const restored = await restoreSubagentContent(state, answer, getMessages);

    expect(restored).toEqual({
      runSteps: ['step'],
      aggregatedContent: [text('Hi'), undefined, saved[0], withChild('two', text('live'))],
    });
    expect(state).toEqual(before);
    expect(getMessages.mock.calls).toEqual([[answer, 'content']]);
  });

  it.each([
    ['no subagent was called', [text('Hi'), call('one', 'calculator')], 'answer'],
    ['every call has its activity', [withChild('one', text('live'))], 'answer'],
    ['the run saved no answer', [call('one')], undefined],
  ])('reads nothing when %s', async (_case, aggregatedContent, messageId) => {
    const getMessages = jest.fn();
    const state = { aggregatedContent };
    await expect(
      restoreSubagentContent(state, { ...answer, messageId }, getMessages),
    ).resolves.toBe(state);
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('fails when the saved answer cannot be read, rather than resume without its activity', async () => {
    const getMessages = jest.fn().mockRejectedValue(new Error('down'));
    await expect(
      restoreSubagentContent({ aggregatedContent: [call('one')] }, answer, getMessages),
    ).rejects.toThrow('down');
  });

  it.each([
    ['is gone', jest.fn().mockResolvedValue([])],
    ['has no activity', jest.fn().mockResolvedValue([{ content: [call('one')] }])],
    ['is of another call', jest.fn().mockResolvedValue([{ content: [withChild('x', text('x'))] }])],
  ])('goes on with what there is when the saved answer %s', async (_case, getMessages) => {
    const state = { aggregatedContent: [call('one')] };
    await expect(restoreSubagentContent(state, answer, getMessages)).resolves.toEqual(state);
  });

  it('keeps the text from before the pause once the call has its result', async () => {
    const getMessages = async () => [{ content: [withChild('one', text('before'))] }];
    const restored = await restoreSubagentContent(
      { aggregatedContent: [call('one')] },
      answer,
      getMessages,
    );
    const content = [call('one')];
    attachSubagentContent(
      content,
      new Map([['one', buffer([text('after')])]]),
      undefined,
      restored?.aggregatedContent,
    );
    expect(callOf(content[0])).toMatchObject({
      subagentIdentity: { subagentAgentId: 'agent_one' },
      subagent_content: [text('before'), text('after')],
    });
  });
});

describe('locateToolInputs', () => {
  const asking = (parent_tool_call_id?: string): Agents.ToolInputInterruptPayload => ({
    type: 'tool_input',
    id: 'pause',
    requests: [],
    ...(parent_tool_call_id && { subagent: { agent_id: 'agent', parent_tool_call_id } }),
  });
  const pathOf = (...args: Parameters<typeof locateToolInputs>) =>
    (locateToolInputs(...args) as Agents.ToolInputInterruptPayload).subagent?.path;
  const saved = (id: string, ...parts: TMessageContentParts[]) => {
    const part = call(id);
    callOf(part).subagent_content = parts;
    return part;
  };

  it('finds the way from the reply, whether the calls are saved or still held apart', () => {
    const live = new Map([
      ['outer', buffer([call('middle')])],
      ['middle', buffer([undefined, call('inner')])],
    ]);
    expect(pathOf(asking('outer'), [call('outer')], live)).toEqual(['outer']);
    const way = ['outer', 'middle', 'inner'];
    expect(pathOf(asking('inner'), [call('other'), call('outer')], live)).toEqual(way);
    const content = [saved('outer', saved('middle', call('inner')))];
    expect(pathOf(asking('inner'), content)).toEqual(way);
    const deeper = new Map([['inner', buffer([call('deepest')])]]);
    expect(pathOf(asking('deepest'), content, deeper)).toEqual([...way, 'deepest']);
  });

  it('keeps the call itself when nothing holds it, also when calls name each other', () => {
    expect(pathOf(asking('lost'), [call('outer')])).toEqual(['lost']);
    const circle = new Map([
      ['one', buffer([call('two')])],
      ['two', buffer([call('one')])],
    ]);
    expect(pathOf(asking('one'), [], circle)).toEqual(['two', 'one']);
  });

  it('leaves the questions of the reply itself and other pauses alone', () => {
    const own = asking();
    expect(locateToolInputs(own, [call('outer')])).toBe(own);
    const approval = { type: 'tool_approval' } as Agents.HumanInterruptPayload;
    expect(locateToolInputs(approval, [])).toBe(approval);
  });
});

describe('stampSkillId', () => {
  const SKILL_ID = '6650f0c2a1b2c3d4e5f60718';
  const skillCalls = new Map([['skill-2', { stepId: 'step-1', skillId: SKILL_ID }]]);

  it('stamps the call where its step keeps it, not the step’s first call', () => {
    const parts = [call('skill-1', 'skill'), call('skill-2', 'skill')];
    const result: { id: string; tool_call: { id: string; skillId?: string } } = {
      id: 'step-1',
      tool_call: { id: 'skill-2' },
    };

    stampSkillId(skillCalls, result, parts, 0);

    expect(result.tool_call.skillId).toBe(SKILL_ID);
    expect(callOf(parts[0])).not.toHaveProperty('skillId');
    expect(callOf(parts[1])).toMatchObject({ id: 'skill-2', skillId: SKILL_ID });
  });

  it('leaves a call alone when its record came from another step', () => {
    const parts = [call('skill-2', 'skill')];
    const result: { id: string; tool_call: { id: string; skillId?: string } } = {
      id: 'step-9',
      tool_call: { id: 'skill-2' },
    };

    stampSkillId(skillCalls, result, parts, 0);

    expect(result.tool_call).not.toHaveProperty('skillId');
    expect(callOf(parts[0])).not.toHaveProperty('skillId');
  });
});
