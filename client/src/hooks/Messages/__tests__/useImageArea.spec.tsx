import React, { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { RecoilRoot } from 'recoil';
import { DialogImage } from '@librechat/chat/components';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Provider as JotaiProvider, createStore, useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  Constants,
  ContentTypes,
  EModelEndpoint,
  ImageEditErrorCode,
  QueryKeys,
} from 'librechat-data-provider';
import {
  ChatContext,
  MessageContext,
  MessagePartsHostProvider,
  createMessagePartsHost,
  areaDraftsAtom,
  areaDraftKey,
  EMPTY_AREA_DRAFT,
  isSubmittingFamily,
  submissionByIndex,
  siblingIdxFamily,
  siblingKey,
  useTurns,
} from '@librechat/chat/react';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { ChatContract } from '@librechat/chat/react';
import useImageArea from '~/hooks/Messages/useImageArea';

const CONVO_ID = 'convo-area-1';
const AGENT_ID = 'agent-area-1';
const BASE_MSG_ID = 'msg-base-1';
const PIC_ID = 'pic-1';

const rect = (x: number) => ({ type: 'rect' as const, x, y: 0.1, width: 0.3, height: 0.3 });

const BASE_CONVO: TConversation = {
  conversationId: CONVO_ID,
  endpoint: EModelEndpoint.agents,
  agent_id: AGENT_ID,
  title: 'Area test',
} as TConversation;

const BASE_MESSAGES: TMessage[] = [
  {
    messageId: 'user-init',
    parentMessageId: Constants.NO_PARENT,
    conversationId: CONVO_ID,
    text: 'Make a picture',
    isCreatedByUser: true,
    sender: 'User',
  } as TMessage,
  {
    messageId: BASE_MSG_ID,
    parentMessageId: 'user-init',
    conversationId: CONVO_ID,
    text: 'Here it is',
    isCreatedByUser: false,
    sender: 'Assistant',
  } as TMessage,
];

function findLatestOnBranch(
  messages: TMessage[],
  siblingIdxFor: (parentId: string) => number,
): string | undefined {
  if (messages.length === 0) {
    return undefined;
  }
  const byParent = new Map<string, TMessage[]>();
  for (const msg of messages) {
    const parent = msg.parentMessageId ?? Constants.NO_PARENT;
    const list = byParent.get(parent) ?? [];
    list.push(msg);
    byParent.set(parent, list);
  }
  let parent: string = Constants.NO_PARENT;
  let current: TMessage | undefined;
  for (let depth = 0; depth < 32; depth++) {
    const children = byParent.get(parent);
    if (!children || children.length === 0) {
      break;
    }
    const idxFromEnd = siblingIdxFor(parent);
    const chosen = children[Math.max(0, children.length - 1 - idxFromEnd)] ?? children[0];
    current = chosen;
    parent = chosen.messageId;
  }
  return current?.messageId;
}

type HarnessControls = {
  getMessages: () => TMessage[];
  setMessages: (next: TMessage[]) => void;
  ask: ChatContract['ask'];
  regenerate: ChatContract['regenerate'];
  setSubmitting: (running: boolean) => void;
  openDialog: () => void;
  closeDialog: () => void;
  stopGenerating: jest.Mock;
};

function setupHarness(initialMessages: TMessage[] = BASE_MESSAGES) {
  const jotaiStore = createStore();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData([QueryKeys.agent, AGENT_ID], {
    id: AGENT_ID,
    name: 'Area Agent',
    imageEdit: true,
  });

  let storedMessages: TMessage[] = [...initialMessages];
  let revision = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    revision += 1;
    listeners.forEach((fn) => fn());
  };

  const stopGenerating = jest.fn(() => Promise.resolve());
  const controlsRef: { current: HarnessControls | null } = { current: null };

  function Harness() {
    const [conversation, setConversation] = useState<TConversation | null>(BASE_CONVO);
    const [dialogOpen, setDialogOpen] = useState(false);
    const isSubmitting = useAtomValue(isSubmittingFamily(0));
    const setIsSubmitting = useSetAtom(isSubmittingFamily(0));
    const setSubmission = useSetAtom(submissionByIndex(0));
    const [branchIdx, setBranchIdx] = useAtom(siblingIdxFamily(siblingKey(BASE_MSG_ID)));

    useSyncExternalStore(
      (onChange) => {
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      },
      () => revision,
    );

    const getMessages = useRef(() => storedMessages).current;
    const setMessages = useRef((next: TMessage[]) => {
      storedMessages = next;
      notify();
    }).current;

    const latestMessageId = findLatestOnBranch(storedMessages, (parentId) =>
      parentId === BASE_MSG_ID ? branchIdx : 0,
    );
    const latestRef = useRef<TMessage | undefined>();
    latestRef.current = storedMessages.find((m) => m.messageId === latestMessageId);

    const { ask, regenerate } = useTurns(
      {
        index: 0,
        files: new Map(),
        setFiles: undefined,
        getMessages,
        setMessages,
        isSubmitting,
        getLatestMessage: () => latestRef.current ?? null,
        setSubmission,
        setConversation,
        conversation,
      },
      {
        logger: { log: jest.fn(), warn: jest.fn(), dir: jest.fn() } as never,
        getEndpointsConfig: () => ({}) as never,
        modelSpecs: [],
        agentsMap: { [AGENT_ID]: { id: AGENT_ID, name: 'Area Agent' } } as never,
        user: { id: 'u1' } as never,
        isTemporary: false,
        getEphemeralAgent: () => null,
        getUserKey: () => undefined,
        getRouteProjectId: () => undefined,
        openNewChat: jest.fn(),
        releaseFiles: jest.fn(),
        clearFilesToDelete: jest.fn(),
        readCodeInputs: () => ({
          workspace: {
            conversation,
            addedConversation: null,
            primaryAgent: undefined,
            addedAgent: undefined,
            agentsMap: undefined,
            startupConfig: undefined,
            statefulCodeSessions: undefined,
            recoveryPending: false,
          },
          approval: {
            conversation,
            startupConfig: undefined,
            reachable: { agents: [] },
          },
          latest: conversation,
        }),
      } as never,
    );

    controlsRef.current = {
      getMessages,
      setMessages,
      ask,
      regenerate,
      setSubmitting: (running: boolean) => {
        setIsSubmitting(running);
        if (!running) {
          setSubmission(null);
        }
      },
      openDialog: () => setDialogOpen(true),
      closeDialog: () => setDialogOpen(false),
      stopGenerating,
    };

    const chatContract = useMemo<ChatContract>(
      () =>
        ({
          index: 0,
          conversation,
          setConversation,
          newConversation: jest.fn(),
          preset: null,
          setPreset: jest.fn(),
          optionSettings: {},
          setOptionSettings: jest.fn(),
          getMessages,
          messagesKey: CONVO_ID,
          setMessages,
          subscribeMessages: (onChange: () => void) => {
            listeners.add(onChange);
            return () => listeners.delete(onChange);
          },
          getMessagesRevision: () => revision,
          setSiblingIdx: setBranchIdx,
          latestMessageId,
          latestMessageDepth: 2,
          useLiveAttachments: () => ({}),
          ask,
          regenerate,
          isSubmitting,
          setIsSubmitting,
          handleRegenerate: jest.fn(),
          handleContinue: jest.fn(),
          stopGenerating,
          handleStopGenerating: jest.fn(),
          abortScroll: false,
          setAbortScroll: jest.fn(),
        }) as unknown as ChatContract,
      [
        conversation,
        getMessages,
        setMessages,
        setBranchIdx,
        latestMessageId,
        ask,
        regenerate,
        isSubmitting,
        setIsSubmitting,
      ],
    );

    const host = useMemo(() => createMessagePartsHost({ useImageArea }), []);

    const children = storedMessages.filter((m) => m.parentMessageId === BASE_MSG_ID);

    return (
      <ChatContext.Provider value={chatContract}>
        <MessagePartsHostProvider host={host}>
          <div data-testid="branch-controls">
            <span data-testid="latest-id">{latestMessageId ?? 'none'}</span>
            <button
              type="button"
              aria-label="Previous sibling message"
              onClick={() => setBranchIdx((i) => Math.min(children.length - 1, i + 1))}
            />
            <button
              type="button"
              aria-label="Next sibling message"
              onClick={() => setBranchIdx((i) => Math.max(0, i - 1))}
            />
          </div>
          <MessageContext.Provider
            value={{ conversationId: CONVO_ID, messageId: BASE_MSG_ID, isExpanded: false }}
          >
            <DialogImage
              isOpen={dialogOpen}
              onOpenChange={setDialogOpen}
              src="/images/pic-1.png"
              title="pic-1.png"
              fileId={PIC_ID}
              downloadImage={jest.fn()}
            />
          </MessageContext.Provider>
        </MessagePartsHostProvider>
      </ChatContext.Provider>
    );
  }

  const view = render(
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <RecoilRoot>
          <Harness />
        </RecoilRoot>
      </JotaiProvider>
    </QueryClientProvider>,
  );

  return {
    view,
    jotaiStore,
    controls: () => controlsRef.current!,
  };
}

describe('useImageArea with mounted DialogImage, real useTurns, and sibling switching', () => {
  it('1. WRONG STOP: running edit on A does not appear on B, and viewing failed A while B generates ordinary text never offers Stop or stops B', () => {
    const { controls, jotaiStore } = setupHarness([...BASE_MESSAGES]);

    // Send area edit A directly under BASE_MSG_ID
    act(() => controls().openDialog());
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
    const box = screen.getByRole('textbox', { name: 'Describe the change' });
    fireEvent.change(box, { target: { value: 'Edit on A' } });
    fireEvent.submit(box.closest('form') as HTMLFormElement);

    expect(screen.getByRole('status')).toHaveTextContent('Editing');
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument();

    // Add sibling Branch B under BASE_MSG_ID, close dialog while A is running, switch to Branch B
    act(() => {
      controls().closeDialog();
      controls().setMessages([
        ...controls().getMessages(),
        {
          messageId: 'user-b',
          parentMessageId: BASE_MSG_ID,
          conversationId: CONVO_ID,
          text: 'Branch B text',
          isCreatedByUser: true,
          sender: 'User',
        } as TMessage,
        {
          messageId: 'reply-b',
          parentMessageId: 'user-b',
          conversationId: CONVO_ID,
          text: 'Branch B answer',
          isCreatedByUser: false,
          sender: 'Assistant',
        } as TMessage,
      ]);
    });
    expect(screen.getByTestId('latest-id')).toHaveTextContent('reply-b');

    act(() => controls().openDialog());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument();
    act(() => controls().closeDialog());

    // Now finish A as FAILED, start an ordinary text turn on B, then switch to failed A while B runs
    const sentIdA = Object.keys(jotaiStore.get(areaDraftsAtom)).find(
      (k) => jotaiStore.get(areaDraftsAtom)[k]?.sentId != null,
    )!;
    act(() => {
      controls().setMessages(
        controls()
          .getMessages()
          .map((m) => (m.parentMessageId === sentIdA ? { ...m, error: true, text: 'Failed' } : m)),
      );
      controls().setSubmitting(false);
    });

    // On Branch B: send an ordinary text follow-up on B (now generating)
    act(() => {
      controls().ask({ text: 'Ordinary text on B', parentMessageId: 'reply-b' });
    });

    // Switch to Branch A (where failed edit A sits) via sibling button while B generates ordinary text
    fireEvent.click(screen.getByRole('button', { name: 'Previous sibling message' }));
    act(() => controls().openDialog());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument();
    expect(controls().stopGenerating).not.toHaveBeenCalled();
  });

  it('2. REVIVED ENTRY: after A is deleted, regenerating B does not read a last sent ID or revive A', () => {
    const { controls, jotaiStore } = setupHarness([
      ...BASE_MESSAGES,
      {
        messageId: 'user-b',
        parentMessageId: BASE_MSG_ID,
        conversationId: CONVO_ID,
        text: 'Branch B text',
        isCreatedByUser: true,
        sender: 'User',
      } as TMessage,
      {
        messageId: 'reply-b',
        parentMessageId: 'user-b',
        conversationId: CONVO_ID,
        text: 'Branch B answer',
        isCreatedByUser: false,
        sender: 'Assistant',
      } as TMessage,
    ]);

    // Send area edit A (which sets sentMessageFamily to sentIdA)
    act(() => controls().openDialog());
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
    const box = screen.getByRole('textbox', { name: 'Describe the change' });
    fireEvent.change(box, { target: { value: 'Soon deleted A' } });
    fireEvent.submit(box.closest('form') as HTMLFormElement);
    act(() => controls().closeDialog());

    const sentIdA = Object.keys(jotaiStore.get(areaDraftsAtom)).find(
      (k) => jotaiStore.get(areaDraftsAtom)[k]?.sentId != null,
    )!;

    // A settles (fails), then user deletes A and its reply from the chat
    act(() => {
      controls().setSubmitting(false);
      controls().setMessages(
        controls()
          .getMessages()
          .filter((m) => m.messageId !== sentIdA && m.parentMessageId !== sentIdA),
      );
    });

    // Now regenerate B (real regenerate leaves sentMessageFamily holding sentIdA!)
    const replyB = controls()
      .getMessages()
      .find((m) => m.messageId === 'reply-b')!;
    act(() => {
      controls().regenerate(replyB);
    });

    // Opening the image must NOT revive deleted A as working or failed
    act(() => controls().openDialog());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue('');
  });

  it('3. LOST RETRY WORK: new text and rectangles on a failed edit (including after invalid area + redraw) survive Back and Escape without touching unsent', () => {
    const picture = areaDraftKey(PIC_ID, BASE_MSG_ID);
    const { controls, jotaiStore } = setupHarness([
      ...BASE_MESSAGES,
      {
        messageId: 'sent-a',
        parentMessageId: BASE_MSG_ID,
        conversationId: CONVO_ID,
        text: 'Original failed prompt',
        isCreatedByUser: true,
        sender: 'User',
        imageEdit: { file_id: PIC_ID, shapes: [rect(0.1)] },
      } as TMessage,
      {
        messageId: 'reply-a',
        parentMessageId: 'sent-a',
        conversationId: CONVO_ID,
        text: 'Error',
        error: true,
        isCreatedByUser: false,
        sender: 'Assistant',
      } as TMessage,
    ]);

    jotaiStore.set(areaDraftsAtom, {
      [picture]: { ...EMPTY_AREA_DRAFT, shapes: [rect(0.5)], text: 'Unsent on picture' },
      'sent-a': {
        ...EMPTY_AREA_DRAFT,
        picture,
        shapes: [rect(0.1)],
        text: 'Original failed prompt',
        sentId: 'sent-a',
      },
    });

    // Part A: normal failure -> edit text + draw new rectangle -> leave via Back -> reopen
    act(() => controls().openDialog());
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Describe the change' }), {
      target: { value: 'Updated retry text' },
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
      'Updated retry text',
    );
    expect(jotaiStore.get(areaDraftsAtom)['sent-a']?.shapes).toHaveLength(1);
    expect(jotaiStore.get(areaDraftsAtom)['sent-a']?.changed?.shapes).toHaveLength(2);
    expect(jotaiStore.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on picture');

    // Also leave via Escape -> still preserved
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
      'Updated retry text',
    );
    expect(jotaiStore.get(areaDraftsAtom)['sent-a']?.changed?.shapes).toHaveLength(2);
    act(() => controls().closeDialog());

    // Part B: invalid area failure -> redraw + edit text -> leave via Back and Escape -> preserved
    act(() => {
      controls().setMessages([
        ...BASE_MESSAGES,
        {
          messageId: 'sent-inv',
          parentMessageId: BASE_MSG_ID,
          conversationId: CONVO_ID,
          text: 'Bad mask',
          isCreatedByUser: true,
          sender: 'User',
          imageEdit: { file_id: PIC_ID, shapes: [rect(0.1)] },
        } as TMessage,
        {
          messageId: 'reply-inv',
          parentMessageId: 'sent-inv',
          conversationId: CONVO_ID,
          text: JSON.stringify({ code: ImageEditErrorCode.invalid }),
          content: [
            {
              type: ContentTypes.ERROR,
              [ContentTypes.ERROR]: JSON.stringify({ code: ImageEditErrorCode.invalid }),
            },
          ],
          error: true,
          isCreatedByUser: false,
          sender: 'Assistant',
        } as TMessage,
      ]);
    });
    jotaiStore.set(areaDraftsAtom, {
      [picture]: { ...EMPTY_AREA_DRAFT, shapes: [rect(0.5)], text: 'Unsent on picture' },
      'sent-inv': {
        ...EMPTY_AREA_DRAFT,
        picture,
        shapes: [rect(0.1)],
        text: 'Bad mask',
        sentId: 'sent-inv',
      },
    });

    act(() => controls().openDialog());
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    // Redraw clears the refusal banner and updates sent-inv directly
    fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Describe the change' }), {
      target: { value: 'Redrawn valid mask' },
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
      'Redrawn valid mask',
    );
    expect(jotaiStore.get(areaDraftsAtom)['sent-inv']?.shapes).toHaveLength(1);
    expect(jotaiStore.get(areaDraftsAtom)['sent-inv']?.changed?.shapes).toHaveLength(2);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
      'Redrawn valid mask',
    );
    expect(jotaiStore.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on picture');
  });

  describe('sent vs changed separation (six ways)', () => {
    const picture = areaDraftKey(PIC_ID, BASE_MSG_ID);
    const doneContent = [
      {
        type: ContentTypes.TOOL_CALL,
        [ContentTypes.TOOL_CALL]: {
          id: 'call-regen',
          args: JSON.stringify({ image_ids: [PIC_ID] }),
        },
      },
    ] as unknown as TMessage['content'];
    const doneAttachment = {
      file_id: 'made-new-1',
      filepath: '/images/made-new-1.png',
      filename: 'made-new-1.png',
      width: 64,
      toolCallId: 'call-regen',
    };

    const seedBranches = () => {
      const messages: TMessage[] = [
        ...BASE_MESSAGES,
        {
          messageId: 'user-b',
          parentMessageId: BASE_MSG_ID,
          conversationId: CONVO_ID,
          text: 'Branch B text',
          isCreatedByUser: true,
          sender: 'User',
        } as TMessage,
        {
          messageId: 'reply-b',
          parentMessageId: 'user-b',
          conversationId: CONVO_ID,
          text: 'Branch B answer',
          isCreatedByUser: false,
          sender: 'Assistant',
        } as TMessage,
        {
          messageId: 'sent-a',
          parentMessageId: BASE_MSG_ID,
          conversationId: CONVO_ID,
          text: 'Original sent prompt',
          isCreatedByUser: true,
          sender: 'User',
          imageEdit: { file_id: PIC_ID, shapes: [rect(0.1)] },
        } as TMessage,
        {
          messageId: 'reply-a',
          parentMessageId: 'sent-a',
          conversationId: CONVO_ID,
          text: 'Text only failure',
          isCreatedByUser: false,
          sender: 'Assistant',
        } as TMessage,
      ];
      const h = setupHarness(messages);
      h.jotaiStore.set(areaDraftsAtom, {
        [picture]: { ...EMPTY_AREA_DRAFT, shapes: [rect(0.6)], text: 'Unsent on picture' },
        'sent-a': {
          ...EMPTY_AREA_DRAFT,
          picture,
          shapes: [rect(0.1)],
          text: 'Original sent prompt',
          sentId: 'sent-a',
        },
      });
      return h;
    };

    const editFailedAndClose = (controls: HarnessControls) => {
      act(() => controls.openDialog());
      fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Describe the change' }), {
        target: { value: 'Changed after failure' },
      });
      fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
      fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
      act(() => controls.closeDialog());
    };

    it.each<[string, () => void]>([
      [
        '1. chat Regenerate while running shows original sent request, not changed text or marks',
        () => {
          const { controls } = seedBranches();
          editFailedAndClose(controls());

          const replyA = controls()
            .getMessages()
            .find((m) => m.messageId === 'reply-a')!;
          act(() => {
            controls().regenerate(replyA);
          });

          act(() => controls().openDialog());
          expect(screen.getByRole('status')).toHaveTextContent('Editing');
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Original sent prompt',
          );
          expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
        },
      ],
      [
        '2. chat Regenerate succeeding while dialog is closed keeps changed on its branch without touching unsent',
        () => {
          const { controls, jotaiStore } = seedBranches();
          editFailedAndClose(controls());

          const replyA = controls()
            .getMessages()
            .find((m) => m.messageId === 'reply-a')!;
          act(() => {
            controls().regenerate(replyA);
          });
          act(() => {
            controls().setMessages([
              ...controls().getMessages(),
              {
                messageId: 'reply-a-ok',
                parentMessageId: 'sent-a',
                conversationId: CONVO_ID,
                content: doneContent,
                attachments: [doneAttachment],
                isCreatedByUser: false,
                sender: 'Assistant',
              } as TMessage,
            ]);
            controls().setSubmitting(false);
          });

          act(() => controls().openDialog());
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.queryByRole('alert')).not.toBeInTheDocument();
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Changed after failure',
          );
          expect(jotaiStore.get(areaDraftsAtom)['sent-a']?.changed?.shapes).toHaveLength(2);
          act(() => controls().closeDialog());

          /* Branch B still has the picture's unsent entry untouched. */
          fireEvent.click(screen.getByRole('button', { name: 'Previous sibling message' }));
          act(() => controls().openDialog());
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Unsent on picture',
          );
        },
      ],
      [
        '3. chat Regenerate succeeding while dialog is open shows Result then keeps changed on reopen without touching unsent',
        () => {
          const { controls, jotaiStore } = seedBranches();
          editFailedAndClose(controls());

          const replyA = controls()
            .getMessages()
            .find((m) => m.messageId === 'reply-a')!;
          act(() => {
            controls().regenerate(replyA);
            controls().openDialog();
          });
          expect(screen.getByRole('status')).toHaveTextContent('Editing');

          act(() => {
            controls().setMessages([
              ...controls().getMessages(),
              {
                messageId: 'reply-a-ok',
                parentMessageId: 'sent-a',
                conversationId: CONVO_ID,
                content: doneContent,
                attachments: [doneAttachment],
                isCreatedByUser: false,
                sender: 'Assistant',
              } as TMessage,
            ]);
            controls().setSubmitting(false);
          });
          expect(screen.getByRole('radio', { name: 'New' })).toBeInTheDocument();

          act(() => controls().closeDialog());
          act(() => controls().openDialog());
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Changed after failure',
          );
          expect(jotaiStore.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on picture');
        },
      ],
      [
        '4. Stop in Editor while picture unsent slot is taken keeps marks on its branch without overwriting unsent',
        () => {
          const { controls, jotaiStore } = seedBranches();
          editFailedAndClose(controls());

          const replyA = controls()
            .getMessages()
            .find((m) => m.messageId === 'reply-a')!;
          act(() => {
            controls().regenerate(replyA);
            controls().openDialog();
          });
          expect(screen.getByRole('status')).toHaveTextContent('Editing');

          fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
          act(() => {
            controls().setMessages(
              controls()
                .getMessages()
                .map((m) =>
                  m.parentMessageId === 'sent-a' && m.messageId !== 'reply-a'
                    ? { ...m, unfinished: true }
                    : m,
                ),
            );
            controls().setSubmitting(false);
          });

          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Changed after failure',
          );
          expect(jotaiStore.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on picture');
          act(() => controls().closeDialog());

          fireEvent.click(screen.getByRole('button', { name: 'Previous sibling message' }));
          act(() => controls().openDialog());
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Unsent on picture',
          );
        },
      ],
      [
        '5. Stop from chat while dialog is closed and picture unsent slot is taken keeps marks on its branch',
        () => {
          const { controls, jotaiStore } = seedBranches();
          editFailedAndClose(controls());

          const replyA = controls()
            .getMessages()
            .find((m) => m.messageId === 'reply-a')!;
          act(() => {
            controls().regenerate(replyA);
          });
          act(() => {
            controls().setMessages([
              ...controls().getMessages(),
              {
                messageId: 'reply-a-stopped',
                parentMessageId: 'sent-a',
                conversationId: CONVO_ID,
                unfinished: true,
                isCreatedByUser: false,
                sender: 'Assistant',
              } as TMessage,
            ]);
            controls().setSubmitting(false);
          });

          act(() => controls().openDialog());
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Changed after failure',
          );
          expect(jotaiStore.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on picture');
        },
      ],
      [
        '6. Result image failing to load while picture unsent slot is taken keeps marks on its branch',
        () => {
          const { controls, jotaiStore } = seedBranches();
          /* No prior changed: even original sent marks must survive a broken result image when unsent is occupied. */
          const replyA = controls()
            .getMessages()
            .find((m) => m.messageId === 'reply-a')!;
          act(() => {
            controls().regenerate(replyA);
            controls().openDialog();
          });
          act(() => {
            controls().setMessages([
              ...controls().getMessages(),
              {
                messageId: 'reply-a-broken',
                parentMessageId: 'sent-a',
                conversationId: CONVO_ID,
                content: doneContent,
                attachments: [doneAttachment],
                isCreatedByUser: false,
                sender: 'Assistant',
              } as TMessage,
            ]);
            controls().setSubmitting(false);
          });

          const resultImg = screen.getByAltText('made-new-1.png');
          fireEvent.error(resultImg);
          expect(screen.getByTestId('result-image-error')).toBeInTheDocument();

          act(() => controls().closeDialog());
          act(() => controls().openDialog());
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Original sent prompt',
          );
          expect(jotaiStore.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on picture');
        },
      ],
    ])('%s', (_label, run) => {
      run();
    });
  });
});
