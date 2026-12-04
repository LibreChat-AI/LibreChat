import { RecoilRoot, useRecoilValue } from 'recoil';
import { act, render } from '@testing-library/react';
import type { AutoSend } from '~/components/Prompts/buttons/AutoSendPrompt';
import PromptsPanel from '../Panel';
import store from '~/store';

let mockAutoSend: AutoSend | undefined;
let mockHost: { alwaysMakeProd: boolean } | undefined;

jest.mock('~/components/Prompts', () => ({
  PromptsAccordion: ({ autoSend }: { autoSend?: AutoSend }) => {
    mockAutoSend = autoSend;
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories cannot close over imports
    const { usePromptsHost } = require('~/components/Prompts/host');
    mockHost = usePromptsHost();
    return null;
  },
}));

let shared: boolean | undefined;
function Reader() {
  shared = useRecoilValue(store.autoSendPrompts);
  return null;
}

describe('PromptsPanel', () => {
  it('hands the prompts panel the shared auto-send preference and its setter', () => {
    render(
      <RecoilRoot>
        <PromptsPanel />
        <Reader />
      </RecoilRoot>,
    );
    expect(mockAutoSend?.pressed).toBe(shared);
    const next = !shared;
    act(() => mockAutoSend?.onPressedChange(next));
    expect(shared).toBe(next);
    expect(mockAutoSend?.pressed).toBe(next);
  });

  it('supplies the production preference to the prompt editors it hosts', () => {
    let stored: boolean | undefined;
    function ReadProd() {
      stored = useRecoilValue(store.alwaysMakeProd);
      return null;
    }
    render(
      <RecoilRoot>
        <PromptsPanel />
        <ReadProd />
      </RecoilRoot>,
    );
    expect(mockHost?.alwaysMakeProd).toBe(stored);
  });
});
