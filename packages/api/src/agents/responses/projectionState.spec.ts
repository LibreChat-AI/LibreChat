import type { Response } from './types';
import { responseInputs, responseForwards, responseToolRound, responseCacheReset } from './types';
import { captureResponseProjectionState, readResponseProjectionState } from './projectionState';

it('restores private SDK round identity only to the exact serialized output call', () => {
  const response = {
    output: [
      {
        id: 'fc_one',
        type: 'function_call',
        call_id: 'call_one',
        name: 'lookup',
        arguments: '{}',
        status: 'completed',
        [responseToolRound]: 'round-one',
      },
    ],
  } as Response;
  const encoded = JSON.stringify(response);
  expect(encoded).not.toContain('round-one');
  const intent = JSON.parse(JSON.stringify(captureResponseProjectionState(response)));
  const restored = JSON.parse(encoded) as Response;
  expect(readResponseProjectionState(restored)).toEqual([]);
  expect(captureResponseProjectionState(restored)).toBeUndefined();
  expect(readResponseProjectionState(restored, intent)).toEqual([]);
  expect(captureResponseProjectionState(restored)).toEqual(intent);
  expect(JSON.stringify(restored)).toBe(encoded);
  for (const corrupted of [
    { rounds: [['fc_missing', 'call_one', 'round-one']] },
    { rounds: [['fc_one', 'call_other', 'round-one']] },
    { rounds: [...intent.rounds, ...intent.rounds] },
    { rounds: [['fc_one', 'call_one', 'x'.repeat(513)]] },
    { reasoning: [{ id: 'rs_invalid', encrypted_content: 'invalid' }] },
  ])
    expect(() =>
      readResponseProjectionState(JSON.parse(encoded), corrupted as typeof intent),
    ).toThrow('Invalid private response turn projection');
});

it('restores what tools asked and the owner answered', () => {
  const inputs = [
    {
      actionId: 'action',
      form: { server: 'calendar', questions: [] },
      answer: { replies: { day: { action: 'accept' as const, content: { day: 'Monday' } } } },
    },
  ];
  const response = {
    output: [],
    [responseInputs]: new Map([['call_one', inputs]]),
  } as unknown as Response;
  expect(JSON.stringify(response)).not.toContain('Monday');
  const state = JSON.parse(JSON.stringify(captureResponseProjectionState(response)));
  const restored = { output: [] } as unknown as Response;
  readResponseProjectionState(restored, state);
  expect(restored[responseInputs]?.get('call_one')).toEqual(inputs);
  expect(() =>
    readResponseProjectionState(restored, { inputs: [['call_one', {}]] } as never),
  ).toThrow('Invalid private response turn projection');
});

it('restores how the model made a forwarded call and why the prompt cache started over', () => {
  const call = { args: '{"name":"lookup"}', dispatched: { name: 'lookup', args: '{}' } };
  const response = {
    output: [],
    [responseForwards]: new Map([['call_one', call]]),
    [responseCacheReset]: ['tools'],
  } as unknown as Response;
  expect(JSON.stringify(response)).not.toContain('lookup');
  const state = JSON.parse(JSON.stringify(captureResponseProjectionState(response)));
  const restored = { output: [] } as unknown as Response;
  readResponseProjectionState(restored, state);
  expect(restored[responseForwards]?.get('call_one')).toEqual(call);
  expect(restored[responseCacheReset]).toEqual(['tools']);
  for (const corrupted of [{ forwards: [['call_one', {}]] }, { cacheReset: 'tools' }])
    expect(() =>
      readResponseProjectionState(restored, corrupted as unknown as typeof state),
    ).toThrow('Invalid private response turn projection');
});
