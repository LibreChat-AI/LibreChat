import type { Agents, TMessage, ToolInputForm } from 'librechat-data-provider';
import { closePendingPause, findPauseActionId, getCallPause, markToolInputs } from '../pending';
import { placePendingAction } from '../parts/place';
import { hasLiveRunPause } from '../steer/pause';

const form: ToolInputForm = {
  server: 'pay',
  questions: [{ key: 'pay', kind: 'link', message: 'Please pay', url: 'https://pay.example' }],
};
const answer = { replies: { pay: { action: 'accept' as const } } };

const call = (id: string, more: Partial<Agents.ToolCall> = {}) => ({
  type: 'tool_call',
  tool_call: { id, name: `${id}_mcp_pay`, args: '{}', type: 'tool_call', ...more },
});

const reply = (...content: ReturnType<typeof call>[]): TMessage =>
  ({ messageId: 'reply', isCreatedByUser: false, content }) as unknown as TMessage;

const action = (actionId: string, ...ids: string[]): Agents.PendingAction =>
  ({
    actionId,
    responseMessageId: 'reply',
    payload: {
      type: 'tool_input',
      id: actionId,
      requests: ids.map((id) => ({
        tool_call_id: id,
        name: id,
        arguments: {},
        request: form,
        round: 1,
      })),
    },
  }) as unknown as Agents.PendingAction;

const getInputs = (message: TMessage | undefined, index = 0) =>
  (message?.content?.[index] as ReturnType<typeof call>).tool_call.inputs;

describe('a pause for a question of a tool', () => {
  it('waits until every call it names is drawn', () => {
    const early = placePendingAction([reply(call('one'))], action('first', 'one', 'two'));
    expect(early?.settled).toBe(false);
    const all = placePendingAction(
      [reply(call('one'), call('two'), call('three'))],
      action('first', 'one', 'two'),
    );
    expect(all?.settled).toBe(true);
    expect(getInputs(all?.message, 1)).toEqual([{ actionId: 'first', form }]);
    expect(getInputs(all?.message, 2)).toBeUndefined();
  });

  it('is found on its call, and is not put there twice', () => {
    const once = placePendingAction([reply(call('one'))], action('first', 'one'))!.message;
    expect(findPauseActionId(once.content)).toBe('first');
    expect(hasLiveRunPause([once])).toBe(true);
    expect(placePendingAction([once], action('first', 'one'))?.changed).toBe(false);
  });

  it('leaves the answer on the call, and the next question comes after it', () => {
    const asked = placePendingAction([reply(call('one'))], action('first', 'one'))!.message;
    const [answered] = markToolInputs([asked], 'first', { one: answer });
    expect(hasLiveRunPause([answered])).toBe(false);
    const again = placePendingAction([answered], action('second', 'one'))!.message;
    expect(getInputs(again)).toEqual([
      { actionId: 'first', form, answer },
      { actionId: 'second', form },
    ]);
  });

  it('is found, answered and taken back on the call of a subagent too', () => {
    const wrap = (more: Partial<Agents.ToolCall> = {}) =>
      call('outer', { subagent_content: [call('deep', more)] } as Partial<Agents.ToolCall>);
    const nested = (message: TMessage | undefined) =>
      (
        message?.content?.[0] as unknown as {
          tool_call: { subagent_content: ReturnType<typeof call>[] };
        }
      ).tool_call.subagent_content[0].tool_call.inputs;
    const asked = placePendingAction([reply(wrap())], action('first', 'deep'))!.message;
    expect(nested(asked)).toEqual([{ actionId: 'first', form }]);
    expect(findPauseActionId(asked.content)).toBe('first');
    const [answered] = markToolInputs([asked], 'first', { deep: answer });
    expect(nested(answered)).toEqual([{ actionId: 'first', form, answer }]);
    expect(nested(closePendingPause([asked])[0])).toBeUndefined();
  });

  it('is taken back when the run ends without an answer', () => {
    const inputs = [
      { actionId: 'first', form, answer },
      { actionId: 'second', form },
    ];
    const [closed] = closePendingPause([reply(call('one', { inputs }))]);
    expect(getInputs(closed)).toEqual([inputs[0]]);
    expect(getCallPause({ inputs, output: 'done' } as Agents.ToolCall)).toBeUndefined();
  });
});
