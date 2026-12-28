import { ErrorTypes, ContentTypes, a2aRuntimeSchema } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { A2ABinding } from './context';
import {
  isA2ATurn,
  canLabelTurn,
  createA2ATitle,
  readHeldCredits,
  resolveA2ATitle,
  settleA2AAnswer,
  createA2ARunOptions,
} from './chat';
import { createA2AChatTurn, createA2ARequestTurn, toA2ARequestMessages } from './turn';
import { normalizeContextMeta } from '../contextMeta';
import { updateChatTurnState } from '../chat/state';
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
const agents = { sdkRuntimes: { travel: { a2a: bind().options, roles: ['ADMIN'] } } };
const configure = (endpoints: object) =>
  ({ config: { endpoints: { agents, ...endpoints } } }) as unknown as { config: AppConfig };
const options = {
  agent: { sdk_runtime: { id: 'travel', protocolVersion: 1 as const } },
  req: configure({}),
};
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

  it('is prepared for a bound agent alone, and the files and steps of its subagents for any', () => {
    const input = { rows, onContext: jest.fn() };
    expect(createA2ARunOptions({ ...options, agent: {} }, input)).toEqual({ a2aSteps: true });
    expect(createA2ARunOptions(options, input).a2aTurn).toBeDefined();
    expect(createA2ARunOptions(options, { onContext: jest.fn() }).a2aTurn).toBeUndefined();
  });

  it('is unpriced, unlabeled and titled without a model for a bound agent alone', () => {
    const local = { ...options, agent: {} };
    updateChatTurnState(options.req, { heldCredits: 7 });
    expect([isA2ATurn(options), isA2ATurn(local)]).toEqual([true, false]);
    expect([readHeldCredits(options), readHeldCredits(local)]).toEqual([0, 7]);
    expect([canLabelTurn(options, 's'), canLabelTurn(local, 's')]).toEqual([false, true]);
    expect(canLabelTurn(local, undefined)).toBe(false);
    expect(resolveA2ATitle(options, 'Hello')).toEqual({ title: 'Hello' });
    expect(resolveA2ATitle(local, 'Hello')).toBeUndefined();
    const req = { ...options.req, body: { isTemporary: true } };
    expect(resolveA2ATitle({ ...options, req }, 'Hello')).toEqual({});
  });

  it.each([
    ['for all endpoints', { all: { titleConvo: false } }],
    ['for the endpoint of the agent', { openAI: { titleConvo: false } }],
    ['for its custom endpoint', { custom: [{ name: 'Local', titleConvo: false }] }, 'Local'],
  ])('has no title when titles are off %s', (_name, off, endpoint = 'openAI') => {
    const agent = { ...options.agent, endpoint };
    expect(resolveA2ATitle({ agent, req: configure(off) }, 'Hello')).toEqual({});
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

describe('files in earlier messages of an API request', () => {
  const user = { role: 'user', content: 'What is on it?' };
  const image = { role: 'user', content: [{ type: 'image_url' }, { type: 'text', text: 'Look' }] };
  const send = (messages: object[], historyTurns: number) => () =>
    createA2ARequestTurn({ messages: [...messages, user], binding: bind({ historyTurns }) });
  const refusal = expect.objectContaining({ code: ErrorTypes.A2A_FILES_UNSUPPORTED });

  it('are refused in a turn that would be sent', () => {
    expect(send([image], 1)).toThrow(refusal);
    expect(send([image, { role: 'user', content: 'Hello' }], 1)()).toMatchObject({
      history: expect.not.stringContaining('Look'),
    });
  });

  it('are found in stored messages, whose reasoning and tool calls are no files', () => {
    const answer = [{ type: 'think', think: 'Hm' }, { type: 'tool_call' }, ...rows[1].content!];
    const stored = [rows[0], { isCreatedByUser: false, text: '', content: answer }];
    const { history } = send(toA2ARequestMessages(stored), 1)();
    expect(history).toContain('User: Hello\n\nAssistant: Hi there');
    for (const extra of [{ files: [{ file_id: 'f1' }] }, { content: [{ type: 'image_url' }] }]) {
      expect(send(toA2ARequestMessages([{ ...rows[0], ...extra }]), 1)).toThrow(refusal);
    }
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
