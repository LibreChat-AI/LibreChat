import type { Response } from './types';
import { captureResponseProjectionState, readResponseProjectionState } from './projectionState';
import { responseToolRound } from './types';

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
