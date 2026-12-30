import React, { useRef, useState } from 'react';
import { RecoilRoot } from 'recoil';
import { useForm } from 'react-hook-form';
import { MemoryRouter } from 'react-router-dom';
import { AskUserQuestions } from '@librechat/chat/components';
import { atom, createStore, Provider, useAtomValue } from 'jotai';
import { render, act, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  QueryKeys,
  ContentTypes,
  LocalStorageKeys,
  APPROVAL_EXPIRED_ERROR,
} from 'librechat-data-provider';
import {
  AskAnswerHostProvider,
  approvalTextAtom,
  askAnswerTextAtom,
  expandedAskActionsAtom,
  pendingApprovalActionFamily,
} from '@librechat/chat/react';
import type { Agents, TMessage } from 'librechat-data-provider';
import type { ExtendedFile, ChatFormValues } from '~/common';
import {
  getAskAnswerDraftId,
  getPendingDraftId,
  getPauseDraftId,
  setFilesDraft,
  getDraft,
  setDraft,
} from '~/utils';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { ChatFormProvider, useChatFormContext } from '~/Providers';
import SideChatSurface from '~/components/Chat/Side/Surface';
import useKeptPauseText from './useKeptPauseText';
import { useAutoSave } from './useAutoSave';

/** The side chat's surface draws the app's composer: here, the one below. */
jest.mock('~/components/Chat/Input/ChatForm', () => ({
  __esModule: true,
  default: ({ index }: { index: number }) => mockChatForm(index),
}));
jest.mock('~/components/Chat/Input/Files/DragDropWrapper', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('~/hooks/Chat/target', () => ({ __esModule: true, default: () => ({ ready: true }) }));

function mockChatForm(index: number) {
  return <Composer index={index} />;
}

const submittingAtom = atom(true);
const action = { actionId: 'a1', responseMessageId: 'reply' } as Agents.PendingAction;
const reply = (content: unknown[]) =>
  [{ messageId: 'reply', isCreatedByUser: false, content }] as unknown as TMessage[];
const asking = reply([
  { type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask' } },
  { type: 'ask_user_question', ask_user_question: { actionId: 'a1', question: {} } },
]);
const ended = (error: string) =>
  reply([
    { type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask' } },
    { type: ContentTypes.ERROR, error },
  ]);

/** The composer as `ChatForm` wires it: autosave first, on the answer's key while the question is
 *  moved here, then the hook under test. */
function Composer({ index }: { index: number }) {
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const { register } = useChatFormContext();
  const [files, setFiles] = useState(new Map<string, ExtendedFile>());
  const isSubmitting = useAtomValue(submittingAtom);
  const pending = useAtomValue(pendingApprovalActionFamily('chat-1'));
  const moved = useAtomValue(expandedAskActionsAtom);
  useAutoSave({
    index,
    conversationId: 'chat-1',
    isSubmitting,
    draftId:
      pending && moved.includes(pending.actionId) ? getAskAnswerDraftId(pending.actionId) : null,
    textAreaRef,
    files,
    setFiles,
  });
  useKeptPauseText('chat-1', textAreaRef, index);
  const { ref, ...field } = register('text');
  return (
    <textarea
      {...field}
      ref={(element) => {
        ref(element);
        textAreaRef.current = element;
      }}
    />
  );
}

function Form({ children }: { children: React.ReactNode }) {
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });
  return <ChatFormProvider {...methods}>{children}</ChatFormProvider>;
}

describe('useKeptPauseText', () => {
  let store: ReturnType<typeof createStore>;
  let queryClient: QueryClient;

  const show = (messages: TMessage[]) =>
    queryClient.setQueryData([QueryKeys.messages, 'chat-1'], messages);
  /** Lets the query cache tell its readers, which it does on the next task. */
  const settle = (change: () => void = () => undefined) =>
    act(async () => {
      change();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  beforeEach(() => {
    localStorage.clear();
    queryClient = new QueryClient();
    queryClient.setQueryData([QueryKeys.files], []);
    show(asking);
    store = createStore();
    store.set(pendingApprovalActionFamily('chat-1'), action);
  });

  const mount = ({ own = store, saveDrafts = true, temporary = false, index = 0 } = {}) => {
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RecoilRoot>
            <Provider store={own}>
              <ChatSettingsContext.Provider
                value={{ ...defaultChatSettings, saveDrafts, isTemporary: temporary }}
              >
                <AskAnswerHostProvider saveDrafts={saveDrafts}>
                  <Form>
                    <Composer index={index} />
                  </Form>
                </AskAnswerHostProvider>
              </ChatSettingsContext.Provider>
            </Provider>
          </RecoilRoot>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const composer = within(view.container).getByRole<HTMLTextAreaElement>('textbox');
    return { ...view, composer };
  };

  const type = (composer: HTMLTextAreaElement, value: string) => {
    fireEvent.change(composer, { target: { value } });
    fireEvent.input(composer, { target: { value } });
  };

  const expire = (error = APPROVAL_EXPIRED_ERROR) =>
    settle(() => {
      store.set(pendingApprovalActionFamily('chat-1'), null);
      show(ended(error));
    });

  it('adds the unsent answer after what the composer holds, and keeps it once the run ends', async () => {
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { composer } = mount();
    type(composer, 'my own draft');

    await expire();

    expect(composer).toHaveValue('my own draft\n\na ripe mango');
    expect(getDraft(getAskAnswerDraftId('a1'))).toBeFalsy();
    expect(getDraft('chat-1')).toBe('my own draft\n\na ripe mango');
    await settle(() => store.set(submittingAtom, false));
    expect(composer).toHaveValue('my own draft\n\na ripe mango');
  });

  it('keeps the latest edit through expiry when storage fills up', async () => {
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { composer } = mount();
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'old' } }));
    const realSetItem = Storage.prototype.setItem;
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith(LocalStorageKeys.TEXT_DRAFT)) {
        throw new Error('quota exceeded');
      }
      realSetItem.call(this, key, value);
    });
    try {
      act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'latest edit' } }));
      await expire();
      expect(composer).toHaveValue('a ripe mango\n\nlatest edit');
      expect(getDraft('chat-1')).toBe('a ripe mango\n\nlatest edit');
    } finally {
      setDraft({ id: 'chat-1', value: '' });
      setItem.mockRestore();
    }
  });

  it('reads the pause off the reply where none is kept beside the list, as in a side chat', async () => {
    const question = { actionId: 'a1', question: { question: 'Which fruit?' } };
    show(reply([{ type: 'ask_user_question', ask_user_question: question }]));
    store = createStore();
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { composer } = mount({ index: 1 });
    await settle();

    await settle(() => show(ended(APPROVAL_EXPIRED_ERROR)));

    expect(composer).toHaveValue('a ripe mango');
  });

  it('takes no notice of a pending record main chat left behind, in a side chat', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { composer } = mount({ index: 1 });
    await settle();

    await settle(() => show(ended(APPROVAL_EXPIRED_ERROR)));

    expect(composer).toHaveValue('a ripe mango');
  });

  it('finds the expiry on a rerun reply that later messages follow', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { composer } = mount();
    const later = {
      messageId: 'later',
      isCreatedByUser: false,
      content: [],
    } as unknown as TMessage;

    await settle(() => {
      store.set(pendingApprovalActionFamily('chat-1'), null);
      show([...ended(APPROVAL_EXPIRED_ERROR), later]);
    });

    expect(composer).toHaveValue('a ripe mango');
  });

  it("saves under autosave's own key while another tab has attachments on the chat", async () => {
    localStorage.setItem('librechat-live-tab:other', JSON.stringify({ seenAt: Date.now() }));
    setFilesDraft('chat-1', { fileIds: ['theirs'], pendingPastes: {}, tabId: 'other' });
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    mount();

    await expire();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

    expect(getDraft('chat-1')).toBeFalsy();
    expect(getDraft(getPendingDraftId(0))).toBe('a ripe mango');
  });

  it('writes no draft of the chat when drafts are off', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { composer } = mount({ saveDrafts: false });

    await expire();

    expect(composer).toHaveValue('a ripe mango');
    expect(getDraft('chat-1')).toBeFalsy();
  });

  it.each([
    ['writes no draft of a temporary chat', 0, ''],
    ['saves the draft of a side chat beside a temporary main chat', 1, 'a ripe mango'],
  ])('%s', async (_, index, draft) => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { composer } = mount({ temporary: true, index });

    await expire();

    expect(composer).toHaveValue('a ripe mango');
    expect(getDraft('chat-1') || '').toBe(draft);
  });

  it('hands over an answer held in memory while draft saving is off', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    const { composer } = mount({ saveDrafts: false });
    type(composer, 'an older message');

    await expire();

    expect(composer).toHaveValue('an older message\n\na ripe mango');
  });

  it('gives each tab on the chat back what was typed in it', async () => {
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    other.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } });
    mount();
    const second = mount({ own: other });

    await expire();
    await settle(() => other.set(pendingApprovalActionFamily('chat-1'), null));

    expect(second.composer).toHaveValue('wrong folder');
  });

  it('restores typed batch answers in the same account only, without sending', () => {
    const open = () => {
      const own = createStore();
      own.set(pendingApprovalActionFamily('chat-1'), action);
      const tab = mount({ own });
      const card = render(
        <Provider store={own}>
          <AskUserQuestions
            actionId="a1"
            questions={[
              { id: 'where', question: 'Where?' },
              { id: 'when', question: 'When?' },
            ]}
          />
        </Provider>,
      );
      return {
        answer: within(card.container).getByRole('textbox'),
        close: () => {
          card.unmount();
          tab.unmount();
        },
      };
    };
    const first = open();
    fireEvent.change(first.answer, { target: { value: 'São Paulo' } });
    first.close();
    localStorage.setItem('librechat-storage-owner', 'another');
    const other = open();
    expect(other.answer).toHaveValue('');
    other.close();
    localStorage.removeItem('librechat-storage-owner');
    expect(open().answer).toHaveValue('São Paulo');
  });

  it('does not resurrect a note erased by the last tab to edit it', async () => {
    const tab = mount();
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    const second = mount({ own: other });
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } }));
    act(() => other.set(approvalTextAtom, { a1: { 'call:reason': 'x' } }));
    act(() => other.set(approvalTextAtom, { a1: { 'call:reason': '' } }));
    second.unmount();
    tab.unmount();
    store = createStore();
    store.set(pendingApprovalActionFamily('chat-1'), action);
    const { composer } = mount();
    expect(store.get(approvalTextAtom)).toEqual({});
    await expire();
    expect(composer).toHaveValue('');
  });

  it('keeps text already typed when saving drafts becomes enabled', () => {
    const off = mount({ saveDrafts: false });
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'already typed' } }));
    off.unmount();
    mount().unmount();
    store = createStore();
    store.set(pendingApprovalActionFamily('chat-1'), action);
    mount();
    expect(store.get(approvalTextAtom).a1?.['call:reason']).toBe('already typed');
  });

  it('returns the saved note to both open tabs when the first consumes it on expiry', async () => {
    const first = mount();
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } }));
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    const second = mount({ own: other });
    await expire();
    await settle(() => other.set(pendingApprovalActionFamily('chat-1'), null));
    expect(first.composer).toHaveValue('wrong folder');
    expect(second.composer).toHaveValue('wrong folder');
  });

  it('saves edits made after another tab typed without losing unrelated fields', () => {
    const first = mount();
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    const second = mount({ own: other });
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'x', 'next:reason': 'keep' } }));
    act(() => other.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } }));
    first.unmount();
    second.unmount();
    store = createStore();
    store.set(pendingApprovalActionFamily('chat-1'), action);
    mount();
    expect(store.get(approvalTextAtom).a1).toEqual({
      'call:reason': 'wrong folder',
      'next:reason': 'keep',
    });
  });

  it.each([
    ['a', 'b', 'a\n\nb'],
    ['longer', 'long', 'longer'],
    ['long', 'longer', 'longer'],
  ])('keeps distinct words on expiry of %s and %s', async (local, shared, expected) => {
    const first = mount();
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': local } }));
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    const second = mount({ own: other });
    act(() => other.set(approvalTextAtom, { a1: { 'call:reason': shared } }));
    second.unmount();
    await expire();
    expect(first.composer).toHaveValue(expected);
    expect(getDraft('chat-1')).toBe(expected);
  });

  it('leaves the other tab’s edit alone when returning to the pause', () => {
    const first = mount();
    act(() => store.set(approvalTextAtom, { a1: { 'call:reason': 'a' } }));
    first.unmount();
    const other = createStore();
    other.set(pendingApprovalActionFamily('chat-1'), action);
    const second = mount({ own: other });
    act(() => other.set(approvalTextAtom, { a1: { 'call:reason': 'b' } }));
    second.unmount();
    mount().unmount();
    expect(store.get(approvalTextAtom).a1?.['call:reason']).toBe('a');
    const fresh = createStore();
    fresh.set(pendingApprovalActionFamily('chat-1'), action);
    mount({ own: fresh });
    expect(fresh.get(approvalTextAtom).a1?.['call:reason']).toBe('b');
  });

  it('hands over the notes typed into approval cards', async () => {
    store.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } });
    const { composer } = mount();

    await expire();

    expect(composer).toHaveValue('wrong folder');
    expect(store.get(approvalTextAtom)).toEqual({});
  });

  it('finds the answer again in a tab opened after the question expired', async () => {
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    mount().unmount();
    store = createStore();
    store.set(submittingAtom, false);
    show(ended(APPROVAL_EXPIRED_ERROR));

    const { composer } = mount();
    await settle();

    expect(composer).toHaveValue('a ripe mango');
  });

  it('keeps the text of a new pause on a reply that carries an older expiry', async () => {
    const older = { type: ContentTypes.ERROR, error: APPROVAL_EXPIRED_ERROR };
    const next = { type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask-2' } };
    show(reply([older, next]));
    const second = { ...action, actionId: 'a2' };
    store.set(pendingApprovalActionFamily('chat-1'), second);
    store.set(askAnswerTextAtom, { a2: 'a ripe mango' });
    const { composer } = mount();
    expect(composer).toHaveValue('');

    await settle(() => {
      store.set(pendingApprovalActionFamily('chat-1'), null);
      show(reply([older, next, older]));
    });

    expect(composer).toHaveValue('a ripe mango');
  });

  it('keeps an answer whose words the draft already contains', async () => {
    store.set(askAnswerTextAtom, { a1: 'staging' });
    const { composer } = mount();
    type(composer, 'compare staging and prod');

    await expire();

    expect(composer).toHaveValue('compare staging and prod\n\nstaging');
  });

  it('takes the answer of the pause last recorded, not of one this tab saw earlier', async () => {
    const { composer } = mount();
    setDraft({ id: getPauseDraftId('chat-1'), value: 'a2\nreply' });
    setDraft({ id: getAskAnswerDraftId('a2'), value: 'a ripe mango' });

    await expire();

    expect(composer).toHaveValue('a ripe mango');
  });

  it('leaves a later pause of another tab alone while this one still shows an older expiry', async () => {
    const record = getPauseDraftId('chat-1');
    setDraft({ id: record, value: 'a2\nreply-2' });
    setDraft({ id: getAskAnswerDraftId('a2'), value: 'a ripe mango' });
    store = createStore();
    store.set(submittingAtom, false);
    show(ended(APPROVAL_EXPIRED_ERROR));

    const { composer } = mount();
    await settle();

    expect(composer).toHaveValue('');
    expect(getDraft(getAskAnswerDraftId('a2'))).toBe('a ripe mango');
    expect(getDraft(record)).toBe('a2\nreply-2');
  });

  it('keeps what this tab typed in the card when another tab saved something after it', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a green pear' });
    const { composer } = mount();

    await expire();

    expect(composer).toHaveValue('a ripe mango');
  });

  it('keeps the answer typed after the question moved to the composer', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe' });
    store.set(expandedAskActionsAtom, ['a1']);
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe' });
    const { composer } = mount();
    expect(composer).toHaveValue('a ripe');
    type(composer, 'a ripe mango');

    await expire();

    expect(composer).toHaveValue('a ripe mango');
  });

  it('brings nothing back that was deleted after the question moved to the composer', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    store.set(expandedAskActionsAtom, ['a1']);
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { composer } = mount();
    type(composer, '');

    await expire();

    expect(composer).toHaveValue('');
  });

  it('leaves the composer alone when the run ends any other way', async () => {
    store.set(askAnswerTextAtom, { a1: 'a ripe mango' });
    setDraft({ id: getAskAnswerDraftId('a1'), value: 'a ripe mango' });
    const { composer } = mount();

    await expire('quota exceeded');

    expect(composer).toHaveValue('');
    expect(getDraft(getAskAnswerDraftId('a1'))).toBe('a ripe mango');
  });

  it('restores the put-aside message and appends the half-typed answer once when an expanded question expires on run end', async () => {
    const { composer } = mount();
    type(composer, 'put-aside message');

    // Move the question into the composer and type an answer.
    await settle(() => store.set(expandedAskActionsAtom, ['a1']));
    expect(composer).toHaveValue('');
    type(composer, 'half-typed answer');

    // Run ends on expiry in the same transition.
    await settle(() => {
      store.set(pendingApprovalActionFamily('chat-1'), null);
      store.set(submittingAtom, false);
      show(ended(APPROVAL_EXPIRED_ERROR));
    });

    expect(composer).toHaveValue('put-aside message\n\nhalf-typed answer');
    expect(getDraft('chat-1')).toBe('put-aside message\n\nhalf-typed answer');
    expect(getDraft(getAskAnswerDraftId('a1'))).toBeFalsy();
  });

  it('restores only the put-aside message when a deleted answer expires on run end', async () => {
    const { composer } = mount();
    type(composer, 'put-aside message');

    await settle(() => store.set(expandedAskActionsAtom, ['a1']));
    type(composer, 'typed then deleted');
    type(composer, '');

    await settle(() => {
      store.set(pendingApprovalActionFamily('chat-1'), null);
      store.set(submittingAtom, false);
      show(ended(APPROVAL_EXPIRED_ERROR));
    });

    expect(composer).toHaveValue('put-aside message');
    expect(getDraft('chat-1')).toBe('put-aside message');
    expect(getDraft(getAskAnswerDraftId('a1'))).toBeFalsy();
  });

  it.each([
    ['ends by itself', reply([{ type: ContentTypes.TEXT, text: 'done' }])],
    ['is stopped', ended('aborted')],
    ['fails', ended('quota exceeded')],
    ['is answered in another tab', reply([{ type: ContentTypes.TEXT, text: 'resumed and done' }])],
  ])(
    'restores only the put-aside message when the run %s while typing an answer',
    async (_cause, finalMessages) => {
      const { composer } = mount();
      type(composer, 'put-aside message');

      await settle(() => store.set(expandedAskActionsAtom, ['a1']));
      expect(composer).toHaveValue('');
      type(composer, 'half-typed answer');

      await settle(() => {
        store.set(pendingApprovalActionFamily('chat-1'), null);
        store.set(submittingAtom, false);
        show(finalMessages);
      });

      expect(composer).toHaveValue('put-aside message');
      expect(getDraft('chat-1')).toBe('put-aside message');
      expect(getDraft(getAskAnswerDraftId('a1'))).toBe('half-typed answer');
    },
  );

  /** A side chat's surface handed `already sent` to send. Its draft prop is the panel's, which
   *  stays where the test holds it until the test passes another. */
  const side = (ask: () => boolean) => {
    const contract = { index: 3, ask, conversation: { conversationId: 'chat-1' } };
    const tree = (draft: string) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RecoilRoot>
            <Provider store={store}>
              <AskAnswerHostProvider saveDrafts={true}>
                <SideChatSurface
                  {...({ contract } as unknown as React.ComponentProps<typeof SideChatSurface>)}
                  ready={true}
                  handedText="already sent"
                  handoffKey="handoff"
                  onHandedTextTaken={() => undefined}
                  onDraftTaken={() => undefined}
                  draft={draft}
                  onDraftChange={() => undefined}
                  clearsFooter={false}
                  focusWhenReady={false}
                />
              </AskAnswerHostProvider>
            </Provider>
          </RecoilRoot>
        </QueryClientProvider>
      </MemoryRouter>
    );
    store.set(pendingApprovalActionFamily('chat-1'), null);
    store.set(submittingAtom, false);
    show([]);
    const view = render(tree('already sent'));
    const composer = within(view.container).getByRole<HTMLTextAreaElement>('textbox');
    return { composer, deliver: (draft: string) => view.rerender(tree(draft)) };
  };

  it('does not bring back words a side chat sent when its emptied draft arrives late', async () => {
    const { composer, deliver } = side(() => {
      store.set(submittingAtom, true);
      return true;
    });
    await settle();

    deliver('');
    await settle(() => show(asking));
    store.set(askAnswerTextAtom, { a1: 'the staging one' });
    await settle(() => store.set(submittingAtom, false));
    await settle(() => show(ended(APPROVAL_EXPIRED_ERROR)));

    expect(composer).toHaveValue('the staging one');
  });

  it('keeps the words a side chat refused to send', async () => {
    const { composer } = side(() => false);
    await settle();

    expect(composer).toHaveValue('already sent');
    expect(getDraft('chat-1')).toBe('already sent');
  });

  it.each([
    ['expires', ended(APPROVAL_EXPIRED_ERROR), 'put-aside message\n\nwrong folder'],
    ['fails', ended('quota exceeded'), 'put-aside message'],
  ])(
    'keeps the put-aside message when a tool approval %s on run end',
    async (_cause, finalMessages, expected) => {
      store.set(approvalTextAtom, { a1: { 'call:reason': 'wrong folder' } });
      const { composer } = mount();
      type(composer, 'put-aside message');

      await settle(() => {
        store.set(pendingApprovalActionFamily('chat-1'), null);
        store.set(submittingAtom, false);
        show(finalMessages);
      });

      expect(composer).toHaveValue(expected);
      expect(getDraft('chat-1')).toBe(expected);
    },
  );
});
