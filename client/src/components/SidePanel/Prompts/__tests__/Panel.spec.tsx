import { RecoilRoot, useRecoilValue } from 'recoil';
import { act, render } from '@testing-library/react';
import type { AutoSend } from '~/components/Prompts/buttons/AutoSendPrompt';
import PromptsPanel from '../Panel';
import store from '~/store';

let mockAutoSend: AutoSend | undefined;

jest.mock('~/components/Prompts', () => ({
  PromptsAccordion: ({ autoSend }: { autoSend?: AutoSend }) => {
    mockAutoSend = autoSend;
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
});
