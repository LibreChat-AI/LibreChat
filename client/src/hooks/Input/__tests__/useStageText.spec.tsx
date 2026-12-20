import { RecoilRoot, useRecoilValue } from 'recoil';
import { act, renderHook } from '@testing-library/react';
import { composerTextareaId } from '~/common';
import useStageText from '../useStageText';
import store from '~/store';

function setup(written?: string) {
  if (written !== undefined) {
    const composer = document.createElement('textarea');
    composer.id = composerTextareaId(0);
    composer.value = written;
    document.body.append(composer);
  }
  return renderHook(
    () => ({ stage: useStageText(0), staged: useRecoilValue(store.activePromptByIndex(0)) }),
    {
      wrapper: RecoilRoot,
      initialProps: {
        /** With this on, a chosen prompt is sent at once. This text must wait all the same. */
        initializeState: ({ set }) => set(store.autoSendPrompts, true),
      },
    },
  );
}

afterEach(() => document.body.replaceChildren());

it.each([
  ['an empty composer', '', 'Fix it'],
  ['a composer that is not there yet', undefined, 'Fix it'],
  ['what is already written', 'Also', '\nFix it'],
])('leaves the text for the composer, next to %s', (_name, written, staged) => {
  const { result } = setup(written);
  act(() => result.current.stage('Fix it'));
  expect(result.current.staged).toBe(staged);
});
