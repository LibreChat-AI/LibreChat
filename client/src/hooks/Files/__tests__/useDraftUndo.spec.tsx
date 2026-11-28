import { createStore, Provider } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { filesFamily, isSubmittingFamily } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import {
  bindComposerLaunch,
  adoptComposerConversation,
  clearAllDrafts,
  clearComposerDrafts,
  getAskAnswerDraftId,
  notifyDraftSubmission,
  registerComposerDraft,
} from '~/utils/drafts';
import useDraftUndo from '../useDraftUndo';

const chip = {
  preview: 'blob:old',
  filepath: '/files/staged',
  file_id: 'staged',
  filename: 'notes.txt',
  size: 5,
  progress: 1,
};
const other = { ...chip, file_id: 'second' };
const files = [chip, other];

function setup(streaming = false, conversation = 'draft') {
  const store = createStore();
  store.set(isSubmittingFamily(0), streaming);
  const pane = filesFamily(0);
  store.set(
    pane,
    new Map([
      [chip.file_id, chip],
      [other.file_id, other],
    ]),
  );
  let router: ReturnType<typeof createMemoryRouter>;
  const { result } = renderHook(useDraftUndo, {
    wrapper: ({ children }: { children: ReactNode }) => {
      router ??= createMemoryRouter([{ path: '/c/:conversationId', element: children }], {
        initialEntries: [`/c/${conversation}`],
      });
      return (
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      );
    },
  });
  const reattach = result.current(files);
  act(() => store.set(pane, new Map()));
  return { store, pane, reattach, router: router! };
}

it('restores only acknowledged chips and preserves later edits to the same draft', () => {
  const { store, pane, reattach } = setup();
  const later = { ...chip, file_id: 'later' };
  act(() => store.set(pane, new Map([[later.file_id, later]])));
  act(() => reattach([chip.file_id]));
  expect([...store.get(pane).values()]).toEqual([later, { ...chip, preview: undefined }]);
});

it.each(['switched', 'sent', 'cleared'])('leaves a %s draft alone', async (event) => {
  const { store, pane, reattach, router } = setup();
  act(() => {
    if (event === 'cleared') clearAllDrafts('draft');
    if (event === 'sent') notifyDraftSubmission(0);
  });
  if (event === 'switched') {
    await act(() => router.navigate('/c/other'));
    await act(() => router.navigate('/c/draft'));
  }
  act(() => reattach([chip.file_id]));
  expect(store.get(pane).size).toBe(0);
});

it('keeps the next unsent draft when an earlier response finishes', () => {
  const { store, pane, reattach } = setup(true);
  act(() => {
    store.set(isSubmittingFamily(0), false);
    clearComposerDrafts(0, 'draft');
    reattach([chip.file_id]);
  });
  expect(store.get(pane).has(chip.file_id)).toBe(true);
});

it('leaves the conversation composer alone when a question collapses during Undo', () => {
  const host = {};
  const releaseAnswer = registerComposerDraft(0, 'draft', getAskAnswerDraftId('question'), host);
  const { store, pane, reattach } = setup();
  releaseAnswer();
  const releaseComposer = registerComposerDraft(0, 'draft', 'draft', host);
  try {
    act(() => reattach([chip.file_id]));
    expect(store.get(pane).size).toBe(0);
  } finally {
    releaseComposer();
  }
});

it('restores the pending chips after the first response assigns a saved conversation URL', async () => {
  const host = {};
  const submission = {};
  window.history.replaceState(null, '', '/c/new');
  const release = registerComposerDraft(0, 'new', 'pending', host);
  let releaseSaved: (() => void) | undefined;
  try {
    const { store, pane, reattach, router } = setup(true, 'new');
    bindComposerLaunch(submission, 0);
    expect(adoptComposerConversation(submission, 'saved', 0)).toBe(true);
    window.history.replaceState(null, '', '/c/saved');
    releaseSaved = registerComposerDraft(0, 'saved', 'saved', host);
    await act(() => router.navigate('/c/saved'));
    act(() => reattach([chip.file_id]));
    expect(store.get(pane).has(chip.file_id)).toBe(true);
  } finally {
    releaseSaved?.();
    release();
    window.history.replaceState(null, '', '/');
  }
});
