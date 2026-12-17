import { readChatTurnState, updateChatTurnState } from './state';

describe('ChatTurnState', () => {
  it('adds to what the run worked out before', () => {
    const req = {};
    updateChatTurnState(req, { streamId: 'stream-1' });
    updateChatTurnState(req, { task: 'task-1' });

    expect(readChatTurnState(req)).toEqual({ streamId: 'stream-1', task: 'task-1' });
  });

  it.each<[string, (req: object) => object]>([
    ['a spread copy', (req) => ({ ...req })],
    ['a copy made from its prototype', (req) => Object.assign(Object.create(req), { body: {} })],
  ])('keeps what %s adds off the request it was copied from', (_label, copyOf) => {
    const req = {};
    updateChatTurnState(req, { streamId: 'stream-1' });
    const copy = copyOf(req);
    updateChatTurnState(copy, { streamId: 'stream-2', task: 'task-2' });

    expect(readChatTurnState(copy)).toEqual({ streamId: 'stream-2', task: 'task-2' });
    expect(readChatTurnState(req)).toEqual({ streamId: 'stream-1' });
  });

  it('is empty without a request, and frozen with one', () => {
    const req = {};
    updateChatTurnState(req, { streamId: 'stream-1' });

    expect(readChatTurnState(undefined)).toEqual({});
    expect(readChatTurnState(null)).toEqual({});
    expect(Object.isFrozen(readChatTurnState(req))).toBe(true);
  });
});
