/**
 * @jest-environment jsdom
 */
import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { BranchMemory, ViewedBranches } from '../recall';
import { siblingIdxFamily } from '../thread';
import { useBranchRecall } from '../recall';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const message = (messageId: string, parentMessageId: string): TMessage =>
  ({ messageId, parentMessageId, conversationId: 'c1', text: messageId }) as TMessage;

const history = [
  message('first', NO_PARENT),
  message('first-edited', NO_PARENT),
  message('reply', 'first'),
  message('reply-again', 'first'),
];

function createMemory(): BranchMemory {
  const saved = new Map<string, ViewedBranches>();
  return {
    read: (id) => saved.get(id) ?? {},
    write: (id, branches) => void saved.set(id, branches),
  };
}

/** A visit has its own store, as a page load does, unless it is handed an earlier one. */
function visit(memory: BranchMemory, messages: TMessage[], store = createStore()) {
  const { unmount } = renderHook(
    () => useBranchRecall({ conversationId: 'c1', messages, memory }),
    { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> },
  );
  return {
    store,
    unmount,
    shown: (parent: string) => store.get(siblingIdxFamily(parent)),
    show: (parent: string, reversed: number) =>
      act(() => store.set(siblingIdxFamily(parent), reversed)),
  };
}

describe('useBranchRecall', () => {
  it('opens on the branch last viewed, even after newer replies were added beside it', () => {
    const memory = createMemory();
    const before = visit(memory, history);
    before.show('c1', 1);
    before.show('first', 1);
    before.unmount();

    const after = visit(memory, [...history, message('reply-elsewhere', 'first')]);

    expect(after.shown('c1')).toBe(1);
    expect(after.shown('first')).toBe(2);
  });

  it('opens on the newest reply once the reader has gone back to it', () => {
    const memory = createMemory();
    const before = visit(memory, history);
    before.show('first', 1);
    before.show('first', 0);
    before.unmount();

    const after = visit(memory, [...history, message('reply-elsewhere', 'first')]);

    expect(after.shown('first')).toBe(0);
  });

  it('falls back to the newest reply when the viewed one was deleted between two visits', () => {
    const memory = createMemory();
    const replies = [...history, message('reply-third', 'first')];
    const before = visit(memory, replies);
    before.show('c1', 1);
    before.show('first', 1);
    before.unmount();

    const after = visit(
      memory,
      replies.filter(({ messageId }) => messageId !== 'reply-again'),
      before.store,
    );

    expect(after.shown('first')).toBe(0);
    expect(after.shown('c1')).toBe(1);
  });
});
