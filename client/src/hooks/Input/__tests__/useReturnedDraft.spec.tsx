import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { act, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { getReasoningStateKey, returnedDraftFamily } from '@librechat/chat/react';
import type { ExtendedFile } from '~/common';
import useComposerRestore from '../useComposerRestore';
import useReturnedDraft from '../useReturnedDraft';
import { useAutoSave } from '../useAutoSave';
import { getDraft } from '~/utils';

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
  const { editToComposer } = useComposerRestore({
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
});
