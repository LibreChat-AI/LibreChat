/**
 * @jest-environment jsdom
 */
import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, render } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import type { BranchMemory, ViewedBranches } from '../recall';
import useThreadRows from '../messages/rows';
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

type Session = {
  messages: TMessage[];
  conversationId?: string;
  isFetching?: boolean;
  isSubmitting?: boolean;
};

/** The recall above the row list, as the chat draws them. */
function List({ session }: { session: Session }) {
  useThreadRows(session.messages, session.conversationId ?? 'c1');
  return null;
}

function Chat({ memory, session }: { memory: BranchMemory; session: Session }) {
  const { messages, conversationId = 'c1', isFetching = false, isSubmitting = false } = session;
  useBranchRecall({ conversationId, messages, isFetching, isSubmitting, memory });
  return <List session={session} />;
}

/** A visit has its own store, as a page load does, unless it is handed an earlier one. */
function visit(memory: BranchMemory, messages: TMessage[], store = createStore()) {
  const draw = (session: Session) => (
    <Provider store={store}>
      <Chat memory={memory} session={session} />
    </Provider>
  );
  const { unmount, rerender } = render(draw({ messages }));
  return {
    store,
    unmount,
    update: (session: Session) => rerender(draw(session)),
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
  it('stays on the viewed reply when the refresh of a cached chat brings a newer one', () => {
    const memory = createMemory();
    const before = visit(memory, history);
    before.show('first', 1);
    before.unmount();
    const refreshed = [...history, message('reply-elsewhere', 'first')];

    const after = visit(memory, history, before.store);
    after.update({ messages: history, isFetching: true });
    after.update({ messages: refreshed });
    expect(after.shown('first')).toBe(2);
    after.unmount();

    expect(visit(memory, refreshed).shown('first')).toBe(2);
  });

  it('stays on the viewed reply when a chat reopened from a new one refreshes', () => {
    const memory = createMemory();
    const chat = visit(memory, history);
    chat.update({ messages: history, isFetching: true });
    chat.update({ messages: history });
    chat.show('first', 1);

    chat.update({ messages: [], conversationId: 'new' });
    chat.update({ messages: history });
    chat.update({ messages: history, isFetching: true });
    chat.update({ messages: [...history, message('reply-elsewhere', 'first')] });

    expect(chat.shown('first')).toBe(2);
  });

  it('opens on a reply viewed in another tab once the refresh brings it', () => {
    const memory = createMemory();
    const replies = [
      ...history,
      message('reply-other-tab', 'first'),
      message('reply-last', 'first'),
    ];
    visit(memory, replies).show('first', 1);

    const after = visit(memory, history);
    after.update({ messages: history, isFetching: true });
    after.update({ messages: replies });

    expect(after.shown('first')).toBe(1);
  });

  it('moves to a reply the reader asks for while a cached chat is still refreshing', () => {
    const memory = createMemory();
    const before = visit(memory, history);
    before.show('first', 1);
    before.unmount();

    const after = visit(memory, history, before.store);
    after.update({ messages: history, isFetching: true });
    after.update({
      messages: [...history, message('reply-new', 'first')],
      isFetching: true,
      isSubmitting: true,
    });

    expect(after.shown('first')).toBe(0);
  });
});
