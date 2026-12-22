import { ErrorTypes, ContentTypes, a2aRuntimeSchema } from 'librechat-data-provider';
import type { A2ABinding } from './context';
import { createA2ATitle, createA2ARunOptions, settleA2AAnswer } from './chat';
import { createA2AChatTurn, createA2ARequestTurn } from './turn';
import { normalizeContextMeta } from '../contextMeta';
import { resolveRunContextMeta } from '../fading';

const card = 'https://agent.example/card.json';
const bind = (options: object = {}): A2ABinding => ({
  runtimeId: 'travel',
  options: a2aRuntimeSchema.parse({ card, ...options }),
});
const contextMeta = (runtimeId: string, contextId = 'ctx-1') => ({
  calibrationRatio: 1,
  a2a: { runtimeId, contextId },
});
const rows = [
  { isCreatedByUser: true, text: 'Hello' },
  { isCreatedByUser: false, text: '', content: [{ type: 'text', text: 'Hi there' }] },
  { isCreatedByUser: true, text: 'Book it', quotes: ['the 9:00 train'] },
];

describe('the turn of a chat', () => {
  it('is the latest message, with what the user quoted', () => {
    const turn = createA2AChatTurn({ rows, binding: bind() });
    expect(turn.text).toContain('Book it');
    expect(turn.text).toContain('the 9:00 train');
    expect(turn.text).not.toContain('Hello');
    expect(turn.history).toBeUndefined();
    expect(turn.contextId).toBeUndefined();
  });

  it('continues the context of the same runtime only, and then sends no history', () => {
    const binding = bind({ historyTurns: 5 });
    const same = createA2AChatTurn({ rows, binding, contextMeta: contextMeta('travel') });
    expect(same).toEqual({ text: expect.any(String), contextId: 'ctx-1' });
    const moved = createA2AChatTurn({ rows, binding, contextMeta: contextMeta('other') });
    expect(moved.contextId).toBeUndefined();
    expect(moved.history).toContain('User: Hello\n\nAssistant: Hi there');
    expect(moved.history).not.toContain('Book it');
  });

  it('sends as many turns as configured', () => {
    const long = [{ isCreatedByUser: true, text: 'First' }, ...rows];
    const { history } = createA2AChatTurn({ rows: long, binding: bind({ historyTurns: 1 }) });
    expect(history).toContain('Hello');
    expect(history).not.toContain('First');
  });

  it('is prepared for a bound agent alone', () => {
    const endpoint = { sdkRuntimes: { travel: { a2a: bind().options, roles: ['ADMIN'] } } };
    const input = { rows, endpoint, onContext: jest.fn() };
    const sdk_runtime = { id: 'travel', protocolVersion: 1 as const };
    expect(createA2ARunOptions({ ...input, agent: {} })).toEqual({});
    expect(createA2ARunOptions({ ...input, agent: { sdk_runtime } }).a2aTurn).toBeDefined();
  });
});

describe('the turn of an API request', () => {
  const refused = (code: ErrorTypes) => expect.objectContaining({ code, status: 400 });

  it('takes one message', () => {
    const content = [{ type: 'input_text', text: 'Hello' }];
    const turn = createA2ARequestTurn({ messages: [{ role: 'user', content }], binding: bind() });
    expect(turn).toEqual({ text: 'Hello', history: undefined });
  });

  it('refuses earlier messages that would be lost, and sends them when configured', () => {
    const messages = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
      { role: 'user', content: 'Book it' },
    ];
    expect(() => createA2ARequestTurn({ messages, binding: bind() })).toThrow(
      refused(ErrorTypes.A2A_HISTORY_UNSUPPORTED),
    );
    const turn = createA2ARequestTurn({ messages, binding: bind({ historyTurns: 3 }) });
    expect(turn.history).toContain('Assistant: Hi there');
  });

  it('refuses instructions, system messages and files', () => {
    const binding = bind({ historyTurns: 3 });
    const user = { role: 'user', content: 'Hello' };
    const system = { role: 'system', content: 'Be brief' };
    const history = refused(ErrorTypes.A2A_HISTORY_UNSUPPORTED);
    const request = (messages: object[], instructions?: string) => () =>
      createA2ARequestTurn({ messages, instructions, binding });
    expect(request([system, user])).toThrow(history);
    expect(request([user], 'Be brief')).toThrow(history);
    expect(request([{ role: 'user', content: [{ type: 'input_image' }] }])).toThrow(
      refused(ErrorTypes.A2A_FILES_UNSUPPORTED),
    );
  });
});

describe('the stored context', () => {
  it('is kept with a run that calibrated nothing, and read back', () => {
    const { a2a } = contextMeta('travel');
    const getEncoding = () => 'o200k_base';
    const uncalibrated = { calibrationRatio: 0, fadingTier: undefined, getEncoding };
    const stored = resolveRunContextMeta({ ...uncalibrated, a2a });
    expect(normalizeContextMeta(stored)).toEqual(stored);
    expect(stored).toMatchObject({ calibrationRatio: 1, a2a });
    expect(resolveRunContextMeta(uncalibrated)).toBeUndefined();
  });

  it('is dropped when it is not usable, and the rest is kept', () => {
    const long = contextMeta('travel', 'x'.repeat(513));
    expect(normalizeContextMeta(long)).toEqual({ calibrationRatio: 1 });
    expect(normalizeContextMeta(contextMeta(''))).toEqual({ calibrationRatio: 1 });
    expect(() => normalizeContextMeta({ calibrationRatio: 9 })).toThrow(RangeError);
  });
});

describe('around the answer', () => {
  it('titles the chat with the start of the message', () => {
    expect(createA2ATitle('  Book\n a train ')).toBe('Book a train');
    expect(createA2ATitle(' ')).toBeUndefined();
    const title = createA2ATitle('word '.repeat(40)) ?? '';
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title).toMatch(/word…$/);
  });

  it('adds no notice to a run that revised nothing', () => {
    const content = [{ type: ContentTypes.TEXT }];
    settleA2AAnswer(undefined, content);
    expect(content).toHaveLength(1);
  });
});
