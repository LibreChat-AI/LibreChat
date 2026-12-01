import { createStore } from 'jotai';
import {
  playgroundSession,
  exitPlayground,
  guardPlaygroundNavigation,
  runPlaygroundAction,
} from './state';

describe('leaving a conversation playground', () => {
  it('resumes normal mode immediately when the editor has no changes', () => {
    const store = createStore();
    store.set(playgroundSession, { conversationId: 'first' });
    store.set(exitPlayground);
    expect(store.get(playgroundSession)).toBeNull();
  });

  it('keeps unsaved role changes until the owner confirms exit', () => {
    const store = createStore();
    store.set(playgroundSession, {
      conversationId: 'first',
      editor: {
        id: 'm',
        action: 'insert',
        requestId: 'r',
        revision: null,
        original: { role: 'user', text: '' },
        draft: { role: 'assistant', text: '' },
      },
    });
    const navigate = jest.fn();
    expect(store.set(guardPlaygroundNavigation, 'second', navigate)).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    expect(store.get(playgroundSession)?.navigate).toBe(navigate);
    store.set(exitPlayground);
    expect(store.get(playgroundSession)).toMatchObject({
      leaving: true,
      editor: { draft: { role: 'assistant' } },
    });
  });

  it('keeps an in-flight save attached to its conversation', () => {
    const store = createStore();
    store.set(playgroundSession, { conversationId: 'first', saving: true });
    const action = jest.fn();
    expect(store.set(runPlaygroundAction, action, 'first')).toBe(false);
    expect(action).not.toHaveBeenCalled();
    store.set(exitPlayground);
    expect(store.get(playgroundSession)).toEqual({ conversationId: 'first', saving: true });
  });
});
