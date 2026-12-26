import React from 'react';
import { createStore, Provider } from 'jotai';
import { renderHook } from '@testing-library/react';
import { APPROVAL_EXPIRED_ERROR, ContentTypes } from 'librechat-data-provider';
import {
  AskAnswerHostProvider,
  approvalTextAtom,
  askAnswerTextAtom,
  expandedAskActionsAtom,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { Agents, TMessage } from 'librechat-data-provider';
import { getAskAnswerDraftId, getPauseDraftId, getDraft, setDraft } from '~/utils';
import useKeptPauseText from './useKeptPauseText';

let mockMessages: TMessage[] = [];
let mockComposer = '';

jest.mock('~/data-provider', () => ({
  useCachedMessages: (_id: string, select: (messages: TMessage[]) => unknown) => ({
    data: select(mockMessages),
  }),
}));

const mockForm = {
  getValues: () => mockComposer,
  setValue: (_name: string, value: string) => {
    mockComposer = value;
  },
};

jest.mock('~/Providers', () => ({
  useOptionalChatFormContext: () => mockForm,
}));

const action = { actionId: 'a1' } as Agents.PendingAction;
const reply = (content: unknown[]) =>
  [{ messageId: 'reply', isCreatedByUser: false, content }] as unknown as TMessage[];
const asking = reply([{ type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask' } }]);
const ended = (error: string) =>
  reply([
    { type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask' } },
    { type: ContentTypes.ERROR, error },
  ]);

describe('useKeptPauseText', () => {
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    localStorage.clear();
    mockMessages = asking;
    mockComposer = '';
    store = createStore();
    store.set(pendingApprovalActionFamily('chat-1'), action);
  });

  const mount = (field?: HTMLTextAreaElement, own = store, saveDrafts = true) =>
    renderHook(() => useKeptPauseText('chat-1', { current: field ?? null }), {
      wrapper: ({ children }) => (
        <Provider store={own}>
          <AskAnswerHostProvider saveDrafts={saveDrafts}>{children}</AskAnswerHostProvider>
        </Provider>
      ),
    });

  const expire = (rerender: () => void, error = APPROVAL_EXPIRED_ERROR) => {
    store.set(pendingApprovalActionFamily('chat-1'), null);
    mockMessages = ended(error);
    rerender();
  };

  it('adds the unsent answer after what the composer holds', () => {
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { rerender } = mount();
    mockComposer = 'my own draft';

    expire(rerender);

    expect(mockComposer).toBe('my own draft\n\na ripe mango');
    expect(getDraft(getAskAnswerDraftId('a1'))).toBeFalsy();
    rerender();
    expect(mockComposer).toBe('my own draft\n\na ripe mango');
  });

  it('saves the kept text as the draft of the chat, so a reload still shows it', () => {
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { rerender } = mount();
    mockComposer = 'my own draft';

    expire(rerender);

    expect(getDraft('chat-1')).toBe('my own draft\n\na ripe mango');
  });

  it('writes no draft of the chat when drafts are off', () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { rerender } = mount(undefined, store, false);

    expire(rerender);

    expect(mockComposer).toBe('a ripe mango');
    expect(getDraft('chat-1')).toBeFalsy();
  });

  it('gives each tab on the chat back what was typed in it', () => {
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    other.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } });
    const first = mount();
    const second = mount(undefined, other);

    expire(first.rerender);
    other.set(pendingApprovalActionFamily('chat-1'), null);
    second.rerender();

    expect(mockComposer).toBe('wrong folder');
  });

  it('hands over the notes typed into approval cards', () => {
    store.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } });
    const { rerender } = mount();

    expire(rerender);

    expect(mockComposer).toBe('wrong folder');
    expect(store.get(approvalTextAtom)).toEqual({});
  });

  it('finds the answer again in a tab opened after the question expired', () => {
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    mount().unmount();
    store = createStore();
    mockMessages = ended(APPROVAL_EXPIRED_ERROR);

    mount();

    expect(mockComposer).toBe('a ripe mango');
  });

  it('hands over an answer held in memory while draft saving is off', () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { rerender } = mount(undefined, store, false);
    mockComposer = 'an older message';

    expire(rerender);

    expect(mockComposer).toBe('an older message\n\na ripe mango');
  });

  it('keeps the text of a new pause on a reply that carries an older expiry', () => {
    const older = { type: ContentTypes.ERROR, error: APPROVAL_EXPIRED_ERROR };
    const next = { type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask-2' } };
    mockMessages = reply([older, next]);
    store.set(pendingApprovalActionFamily('chat-1'), { actionId: 'a2' } as Agents.PendingAction);
    store.set(askAnswerTextAtom, { a2: 'a ripe mango' });
    const { rerender } = mount();
    expect(mockComposer).toBe('');

    store.set(pendingApprovalActionFamily('chat-1'), null);
    mockMessages = reply([older, next, older]);
    rerender();

    expect(mockComposer).toBe('a ripe mango');
  });

  it('keeps an answer whose words the draft already contains', () => {
    store.set(askAnswerTextAtom, { a1: 'staging' });
    const { rerender } = mount();
    mockComposer = 'compare staging and prod';

    expire(rerender);

    expect(mockComposer).toBe('compare staging and prod\n\nstaging');
  });

  it('takes the answer of the pause last recorded, not of one this tab saw earlier', () => {
    const { rerender } = mount();
    setDraft({ id: getPauseDraftId('chat-1'), value: 'a2' });
    setDraft({ id: getAskAnswerDraftId('a2'), value: 'a ripe mango' });

    expire(rerender);

    expect(mockComposer).toBe('a ripe mango');
  });

  it('keeps what this tab typed in the card when another tab saved something after it', () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a green pear' });
    const { rerender } = mount();

    expire(rerender);

    expect(mockComposer).toBe('a ripe mango');
  });

  it('takes the saved answer of a question moved to the composer, newer than the card text', () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe' });
    store.set(expandedAskActionsAtom, ['a1']);
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { rerender } = mount();

    expire(rerender);

    expect(mockComposer).toBe('a ripe mango');
  });

  it('leaves the composer alone when the run ends any other way', () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { rerender } = mount();

    expire(rerender, 'quota exceeded');

    expect(mockComposer).toBe('');
    expect(getDraft(getAskAnswerDraftId('a1'))).toBe('a ripe mango');
  });
});
