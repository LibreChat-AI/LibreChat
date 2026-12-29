import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { ReasoningEffort } from 'librechat-data-provider';
import { act, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import {
  returnedDraftFamily,
  getReasoningStateKey,
  queuedMessagesByConvoId,
  pendingQuotesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { ExtendedFile } from '~/common';
import { getDraft, setComposerContextDraft, getComposerContextDraft } from '~/utils';
import useComposerRestore from '../useComposerRestore';
import useReturnedDraft from '../useReturnedDraft';
import { useAutoSave } from '../useAutoSave';

const CHAT = 'convo-1';
let mockForm: ReturnType<typeof useForm<{ text: string }>>;

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useSetRecoilState: () => jest.fn(),
}));
jest.mock('~/store', () => ({ ephemeralAgentByConvoId: (id: string) => id }));
jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({ saveDrafts: true, isTemporary: false }),
}));
jest.mock('~/Providers', () => ({ useChatFormContext: () => mockForm }));
jest.mock('~/data-provider', () => ({ useGetFiles: () => ({ data: [] }) }));
jest.mock('~/hooks/Files/useFileHandling', () => ({ hasInFlightUpload: () => false }));

function Box({ isSubmitting }: { isSubmitting: boolean }) {
  const methods = useForm<{ text: string }>({ defaultValues: { text: '' } });
  mockForm = methods;
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
  useAutoSave({ conversationId: CHAT, isSubmitting, textAreaRef, files, setFiles });
  const { editToComposer, canRestoreToComposer } = useComposerRestore({
    files,
    methods,
    setFiles,
    textAreaRef,
    conversationId: CHAT,
    answerModeActive: false,
  });
  useReturnedDraft({
    index: 0,
    methods,
    textAreaRef,
    isSubmitting,
    editToComposer,
    canRestoreToComposer,
    conversationId: CHAT,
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
});
