import { createStore } from 'jotai';
import {
  playgroundSession,
  exitPlayground,
  guardPlaygroundNavigation,
  runPlaygroundAction,
  reanchor,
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

describe('a draft whose anchor was removed', () => {
  const draft = { role: 'user' as const, text: 'Keep me' };
  const editor = {
    id: 'removed',
    action: 'insert' as const,
    original: draft,
    draft,
    requestId: 'request',
    revision: null,
    parent: 'parent',
  };
  const before = [
    { messageId: 'parent' },
    { messageId: 'removed', parentMessageId: 'parent' },
    { messageId: 'first', parentMessageId: 'removed' },
    { messageId: 'second', parentMessageId: 'removed' },
  ];

  it('stays where it is while the anchor exists', () => {
    expect(reanchor(editor, before, before)).toBeNull();
  });

  it("moves to the removed message's surviving parent", () => {
    const after = before.filter((message) => message.messageId !== 'removed');
    expect(reanchor(editor, before, after)).toEqual({ messageId: 'parent' });
  });

  it('follows the branch the reader selected when the parent is gone too', () => {
    const after = before.filter((message) => !['removed', 'parent'].includes(message.messageId));
    expect(reanchor(editor, before, after, 1)).toEqual(after[1]);
    expect(reanchor(editor, before, after, 0)).toEqual(after[0]);
    expect(reanchor(editor, before, after, 9)).toEqual(after[1]);
  });

  it('falls back to the message next to the removed one', () => {
    const lone = [{ messageId: 'older' }, { messageId: 'removed' }, { messageId: 'newer' }];
    const after = [{ messageId: 'older' }, { messageId: 'newer' }];
    expect(reanchor(editor, lone, after)).toEqual({ messageId: 'older' });
    expect(reanchor(editor, lone.slice(1), after.slice(1))).toEqual({ messageId: 'newer' });
  });

  it('has nowhere to go in an empty thread', () => {
    expect(reanchor(editor, before, [])).toBeNull();
  });
});
