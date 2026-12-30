import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { ReasoningEffort } from 'librechat-data-provider';
import { act, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import {
  SIDE_CHAT_PANE,
  returnedDraftFamily,
  getReasoningStateKey,
  queuedMessagesByConvoId,
  pendingQuotesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { QueuedMessage } from '@librechat/chat';
import type { ExtendedFile } from '~/common';
import {
  getDraft,
  getParkedDrafts,
  persistParkedDraft,
  setComposerContextDraft,
  getComposerContextDraft,
  collectDraftedAttachmentIds,
} from '~/utils';
import useComposerRestore from '../useComposerRestore';
import useReturnedDraft from '../useReturnedDraft';
import { useAutoSave } from '../useAutoSave';

const CHAT = 'convo-1';
let mockForm: ReturnType<typeof useForm<{ text: string }>>;
let mockSaveDrafts = true;
let lastRestore: ReturnType<typeof useComposerRestore>['restoreReclaimedSteer'];

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useSetRecoilState: () => jest.fn(),
}));
jest.mock('~/store', () => ({ ephemeralAgentByConvoId: (id: string) => id }));
jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({ saveDrafts: mockSaveDrafts, isTemporary: false }),
}));
jest.mock('~/Providers', () => ({ useChatFormContext: () => mockForm }));
jest.mock('~/data-provider', () => ({ useGetFiles: () => ({ data: [] }) }));
jest.mock('~/hooks/Files/useFileHandling', () => ({ hasInFlightUpload: () => false }));

function Box({
  isSubmitting,
  index = 0,
  conversationTemporary = false,
}: {
  isSubmitting: boolean;
  index?: number;
  conversationTemporary?: boolean;
}) {
  const methods = useForm<{ text: string }>({ defaultValues: { text: '' } });
  mockForm = methods;
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
  const { settleText } = useAutoSave({
    conversationId: CHAT,
    isSubmitting,
    textAreaRef,
    files,
    setFiles,
  });
  const { editToComposer, restoreReclaimedSteer, canRestoreToComposer } = useComposerRestore({
    files,
    methods,
    setFiles,
    textAreaRef,
    conversationId: CHAT,
    answerModeActive: false,
    settleText,
    persistRestoredContext: mockSaveDrafts,
  });
  lastRestore = restoreReclaimedSteer;
  useReturnedDraft({
    index,
    methods,
    textAreaRef,
    isSubmitting,
    editToComposer,
    canRestoreToComposer,
    conversationId: CHAT,
    conversationTemporary,
    settleText,
  });
  const { ref, ...field } = methods.register('text');
  return (
    <textarea
      {...field}
      aria-label="Message"
      ref={(element) => {
        ref(element);
        textAreaRef.current = element;
      }}
    />
  );
}

describe('useReturnedDraft', () => {
  const store = createStore();
  const view = (isSubmitting: boolean) => (
    <JotaiProvider store={store}>
      <Box isSubmitting={isSubmitting} />
    </JotaiProvider>
  );

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockSaveDrafts = true;
    store.set(pendingQuotesByConvoId(CHAT), []);
    store.set(pendingManualSkillsByConvoId(CHAT), []);
    store.set(pendingReasoningOverrideFamily(getReasoningStateKey(CHAT, 0)), undefined);
    store.set(queuedMessagesByConvoId(CHAT), []);
    store.set(returnedDraftFamily(getReasoningStateKey(CHAT, 0)), null);
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('gives the text back when the send has ended, and saves it for this chat', () => {
    const { rerender, unmount } = render(view(false));
    rerender(view(true));
    act(() => store.set(returnedDraftFamily(getReasoningStateKey(CHAT, 0)), { text: 'Ship it' }));
    expect(screen.getByRole('textbox')).toHaveValue('');

    rerender(view(false));
    expect(screen.getByRole('textbox')).toHaveValue('Ship it');
    act(() => jest.advanceTimersByTime(1000));
    expect(getDraft(CHAT)).toBe('Ship it');

    unmount();
    render(view(false));
    expect(screen.getByRole('textbox')).toHaveValue('Ship it');
  });

  it.each([
    [
      'quote',
      (s: ReturnType<typeof createStore>) => s.set(pendingQuotesByConvoId(CHAT), ['fresh quote']),
      (s: ReturnType<typeof createStore>) =>
        expect(s.get(pendingQuotesByConvoId(CHAT))).toEqual(['fresh quote']),
    ],
    [
      'skill',
      (s: ReturnType<typeof createStore>) =>
        s.set(pendingManualSkillsByConvoId(CHAT), ['fresh-skill']),
      (s: ReturnType<typeof createStore>) =>
        expect(s.get(pendingManualSkillsByConvoId(CHAT))).toEqual(['fresh-skill']),
    ],
    [
      'reasoning override',
      (s: ReturnType<typeof createStore>) =>
        s.set(pendingReasoningOverrideFamily(getReasoningStateKey(CHAT, 0)), {
          key: 'reasoning_effort',
          value: ReasoningEffort.low,
        }),
      (s: ReturnType<typeof createStore>) =>
        expect(s.get(pendingReasoningOverrideFamily(getReasoningStateKey(CHAT, 0)))).toEqual({
          key: 'reasoning_effort',
          value: ReasoningEffort.low,
        }),
    ],
  ])(
    'keeps live staged %s untouched and parks the interrupted draft in the follow-up queue',
    (_label, stage, assertKept) => {
      const { unmount } = render(view(false));
      act(() => {
        stage(store);
        setComposerContextDraft(CHAT, {
          quotes: ['old quote'],
          manualSkills: ['old-skill'],
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
        });
        store.set(returnedDraftFamily(getReasoningStateKey(CHAT, 0)), {
          interrupted: true,
          messageId: 'm-1',
          text: 'Interrupted message',
          quotes: ['old quote'],
          manualSkills: ['old-skill'],
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
        });
      });

      expect(screen.getByRole('textbox')).toHaveValue('');
      assertKept(store);
      expect(getComposerContextDraft(CHAT)).not.toEqual(
        expect.objectContaining({ quotes: expect.arrayContaining(['old quote']) }),
      );
      expect(store.get(returnedDraftFamily(getReasoningStateKey(CHAT, 0)))).toBeNull();
      expect(store.get(queuedMessagesByConvoId(CHAT))).toEqual([
        expect.objectContaining({
          text: 'Interrupted message',
          needsExplicitSend: true,
          quotes: ['old quote'],
          manualSkills: ['old-skill'],
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
        }),
      ]);

      // Parked interrupted draft survives a full page reload (fresh Jotai store).
      unmount();
      const reloaded = createStore();
      render(
        <JotaiProvider store={reloaded}>
          <Box isSubmitting={false} />
        </JotaiProvider>,
      );
      expect(reloaded.get(queuedMessagesByConvoId(CHAT))).toEqual([
        expect.objectContaining({
          id: 'returned-m-1',
          text: 'Interrupted message',
          needsExplicitSend: true,
        }),
      ]);
    },
  );

  it('protects parked attachments, persists edits back to the composer, and prunes deletions', () => {
    const { unmount } = render(view(false));
    act(() => {
      store.set(pendingQuotesByConvoId(CHAT), ['live quote']);
      store.set(returnedDraftFamily(getReasoningStateKey(CHAT, 0)), {
        interrupted: true,
        messageId: 'm-edit',
        text: 'Parked text',
        files: [{ file_id: 'parked-file', filename: 'note.txt', filepath: '/note.txt' }],
        quotes: ['parked quote'],
        manualSkills: ['parked-skill'],
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      });
    });

    // Excluding the chat composer draft must still protect files claimed by its parked queue row.
    expect(collectDraftedAttachmentIds([CHAT]).has('parked-file')).toBe(true);

    // Clear the live quote and edit the parked row back into the composer, then reload immediately.
    act(() => {
      store.set(pendingQuotesByConvoId(CHAT), []);
    });
    const [parked] = store.get(queuedMessagesByConvoId(CHAT));
    act(() => {
      expect(
        lastRestore(
          parked.text,
          parked.files,
          {
            quotes: parked.quotes,
            manualSkills: parked.manualSkills,
            reasoningOverride: parked.reasoningOverride,
          },
          CHAT,
        ),
      ).toBe(true);
      store.set(queuedMessagesByConvoId(CHAT), []);
    });

    expect(getDraft(CHAT)).toBe('Parked text');
    expect(getComposerContextDraft(CHAT)).toEqual(
      expect.objectContaining({
        quotes: ['parked quote'],
        manualSkills: ['parked-skill'],
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      }),
    );
    expect(getParkedDrafts(CHAT)).toEqual([]);

    // Reloading after editing keeps both text and composer context without resurrecting the row.
    unmount();
    const afterEdit = createStore();
    const { unmount: unmountAfterEdit } = render(
      <JotaiProvider store={afterEdit}>
        <Box isSubmitting={false} />
      </JotaiProvider>,
    );
    expect(screen.getByRole('textbox')).toHaveValue('Parked text');
    expect(afterEdit.get(pendingQuotesByConvoId(CHAT))).toEqual(['parked quote']);
    expect(afterEdit.get(pendingManualSkillsByConvoId(CHAT))).toEqual(['parked-skill']);
    expect(afterEdit.get(pendingReasoningOverrideFamily(getReasoningStateKey(CHAT, 0)))).toEqual({
      key: 'reasoning_effort',
      value: ReasoningEffort.high,
    });
    expect(afterEdit.get(queuedMessagesByConvoId(CHAT))).toEqual([]);
    unmountAfterEdit();

    // Deleting a parked row while saveDrafts is off or while submitting must not resurrect it.
    localStorage.clear();
    sessionStorage.clear();
    const storeOff = createStore();
    const { rerender: rerenderOff, unmount: unmountOff } = render(
      <JotaiProvider store={storeOff}>
        <Box isSubmitting={false} />
      </JotaiProvider>,
    );
    act(() => {
      storeOff.set(pendingQuotesByConvoId(CHAT), ['live']);
      storeOff.set(returnedDraftFamily(getReasoningStateKey(CHAT, 0)), {
        interrupted: true,
        messageId: 'm-del',
        text: 'Will delete while saving off',
      });
    });
    expect(getParkedDrafts(CHAT)).toHaveLength(1);

    mockSaveDrafts = false;
    rerenderOff(
      <JotaiProvider store={storeOff}>
        <Box isSubmitting={false} />
      </JotaiProvider>,
    );
    act(() => {
      storeOff.set(queuedMessagesByConvoId(CHAT), []);
    });
    expect(getParkedDrafts(CHAT)).toEqual([]);
    unmountOff();

    mockSaveDrafts = true;
    const storeRun = createStore();
    const { unmount: unmountSeed } = render(
      <JotaiProvider store={storeRun}>
        <Box isSubmitting={false} />
      </JotaiProvider>,
    );
    act(() => {
      storeRun.set(pendingQuotesByConvoId(CHAT), ['live']);
      storeRun.set(returnedDraftFamily(getReasoningStateKey(CHAT, 0)), {
        interrupted: true,
        messageId: 'm-run',
        text: 'Will delete during active run',
      });
    });
    unmountSeed();

    const storeActive = createStore();
    const { rerender: rerenderActive } = render(
      <JotaiProvider store={storeActive}>
        <Box isSubmitting={true} />
      </JotaiProvider>,
    );
    expect(storeActive.get(queuedMessagesByConvoId(CHAT))).toHaveLength(1);
    act(() => {
      storeActive.set(queuedMessagesByConvoId(CHAT), []);
    });
    rerenderActive(
      <JotaiProvider store={storeActive}>
        <Box isSubmitting={false} />
      </JotaiProvider>,
    );
    expect(storeActive.get(queuedMessagesByConvoId(CHAT))).toEqual([]);
    expect(getParkedDrafts(CHAT)).toEqual([]);
  });

  it('hydrates and clears delivery-uncertain queued rows across reload in main and side chat, never in temporary chats', () => {
    const uncertainRow: QueuedMessage = {
      id: 'q-uncertain-1',
      text: 'Check attached report',
      createdAt: 10,
      needsExplicitSend: true,
      deliveryUncertain: true,
      clientRequestId: 'req-1',
      sentMessageIds: ['u-1'],
      files: [{ file_id: 'f-report' }],
      quotes: ['key excerpt'],
    };

    // Main chat reload restores the persisted row with files and quotes intact.
    persistParkedDraft(CHAT, uncertainRow);
    const reloadedMain = createStore();
    const { unmount: unmountMain } = render(
      <JotaiProvider store={reloadedMain}>
        <Box isSubmitting={false} />
      </JotaiProvider>,
    );
    expect(reloadedMain.get(queuedMessagesByConvoId(CHAT))).toEqual([uncertainRow]);
    expect(collectDraftedAttachmentIds().has('f-report')).toBe(true);

    // Clearing the row (e.g. after server confirmation or removal) clears sessionStorage too.
    act(() => {
      reloadedMain.set(queuedMessagesByConvoId(CHAT), []);
    });
    expect(getParkedDrafts(CHAT)).toEqual([]);
    unmountMain();

    // Side chat pane also hydrates persisted uncertain rows.
    persistParkedDraft(CHAT, uncertainRow);
    const reloadedSide = createStore();
    const { unmount: unmountSide } = render(
      <JotaiProvider store={reloadedSide}>
        <Box isSubmitting={false} index={SIDE_CHAT_PANE} />
      </JotaiProvider>,
    );
    expect(reloadedSide.get(queuedMessagesByConvoId(CHAT))).toEqual([uncertainRow]);
    unmountSide();

    // Temporary conversation never hydrates or writes parked rows to sessionStorage.
    sessionStorage.clear();
    const tempStore = createStore();
    const { unmount: unmountTemp } = render(
      <JotaiProvider store={tempStore}>
        <Box isSubmitting={false} conversationTemporary />
      </JotaiProvider>,
    );
    act(() => {
      tempStore.set(queuedMessagesByConvoId(CHAT), [uncertainRow]);
    });
    expect(getParkedDrafts(CHAT)).toEqual([]);
    unmountTemp();
  });
});
