import { Overwrite, Send } from '@langchain/langgraph';
import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import { encodeSdkValue, decodeSdkValue } from './wire';

describe('SDK wire data', () => {
  it('round-trips checkpoint messages and structured values without confusing user tag fields', () => {
    const source = {
      messages: [
        new HumanMessage('hello'),
        new AIMessage({
          content: '',
          response_metadata: {
            bytes: new Uint8Array([1, 255]),
            date: new Date('2026-01-01'),
            counter: BigInt(2),
            map: new Map([['data', new Set([1])]]),
          },
          tool_calls: [
            {
              id: 'call',
              name: 'inspect',
              args: { nested: { $sdk: 'undefined', value: 'user data' } },
            },
          ],
        }),
      ],
      bytes: new Uint8Array([1, 2, 255]),
      map: new Map([['key', new Set([1, 2])]]),
      send: new Send('inspect', { subject: 'fixture' }),
      numbers: [NaN, Infinity, -Infinity, -0],
      missing: undefined,
      number: BigInt('12345678901234567890'),
      date: new Date('2026-01-01Z'),
    };
    const result = decodeSdkValue(
      JSON.parse(JSON.stringify(encodeSdkValue(source))),
    ) as typeof source;
    expect(result.messages[0]).toBeInstanceOf(HumanMessage);
    expect(result.messages[1]).toBeInstanceOf(AIMessage);
    expect(result).toEqual(source);
  });
  it('keeps provider message fields with copied branding as data', () => {
    const message = new AIMessage('provider result');
    const fields = { ...message, content: 'provider result' };
    const stored = decodeSdkValue(
      JSON.parse(JSON.stringify(encodeSdkValue(fields))),
    ) as typeof fields;
    expect(stored.content).toBe('provider result');
    expect(stored).not.toBeInstanceOf(AIMessage);
  });
  it('preserves native reducer replacement in checkpoints, including empty channel writes', () => {
    const state = {
      messages: new Overwrite([new HumanMessage('replacement')]),
      pending: new Overwrite([]),
    };
    const result = decodeSdkValue(
      JSON.parse(JSON.stringify(encodeSdkValue(state))),
    ) as typeof state;
    expect(Overwrite.isInstance(result.messages)).toBe(true);
    expect(result.messages).toEqual(state.messages.toJSON());
    expect(result.pending).toEqual(state.pending.toJSON());
  });
  it('refuses closures instead of serializing host behavior', () => {
    expect(() => encodeSdkValue({ secretProvider: () => 'secret' })).toThrow('not serializable');
  });
});

it('refuses unknown classes instead of silently losing graph state', () => {
  class UnregisteredState {
    value = 'private';
  }
  expect(() => encodeSdkValue(new UnregisteredState())).toThrow('class is not serializable');
});
