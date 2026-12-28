import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import { followsHook } from './continuation';

const person = new HumanMessage('Fix the build');
const answer = new AIMessage('Done');
const steer = new HumanMessage({
  content: 'Use the other branch.',
  additional_kwargs: { role: 'user', source: 'steer' },
});
const tool = new ToolMessage({ content: 'ok', tool_call_id: 'call-1' });
const hook = new HumanMessage({
  content: 'Run the tests first.',
  additional_kwargs: { role: 'system', isMeta: true, source: 'hook' },
});

describe('followsHook', () => {
  it.each([
    ['there is nothing yet', [], false],
    ['a person asked', [person, answer], false],
    ['a hook asked for more', [person, answer, hook], true],
    ['tools ran since a hook asked', [person, answer, hook, answer, tool, answer], true],
    ['a person wrote since a hook asked', [person, answer, hook, answer, person, answer], false],
    ['a hook only added to a tool result', [person, answer, tool, hook, answer], false],
    [
      'a hook asked, and later one added to a tool result',
      [person, answer, hook, answer, tool, hook, answer],
      true,
    ],
    ['a hook asked beside a message of the person', [person, answer, person, hook], true],
    [
      'a person wrote while tools ran since a hook asked',
      [person, answer, hook, answer, tool, hook, steer, answer, tool, answer],
      false,
    ],
    ['a hook asked after a person wrote', [person, tool, steer, answer, hook, answer], true],
  ])('when %s: %#', (_case, messages, expected) => {
    expect(followsHook(messages)).toBe(expected);
  });
});
