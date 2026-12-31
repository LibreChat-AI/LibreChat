import React from 'react';
import { act, render } from '@testing-library/react';
import { RecoilRoot, useRecoilValue, useSetRecoilState } from 'recoil';
import { createStore, Provider as JotaiProvider, useAtomValue } from 'jotai';
import { pendingComposerTextByConvoId, useChatSurface } from '@librechat/chat/react';
import type { ChatSurface } from '@librechat/chat/react';
import { reviewAtom } from '../Work/state';
import AppChatSurface from '../Surface';
import store from '~/store';

/** The feature reads its host through {@link ChatSurface}; this is the other
 *  half — that the application's adapter answers with the reader's real
 *  preferences and drives the real shell when the feature asks. */
describe('AppChatSurface', () => {
  const renderSurface = () => {
    const jotaiStore = createStore();
    const seen = { current: null as ChatSurface | null };
    const app = {
      artifactsVisible: true as boolean,
      currentArtifactId: null as string | null,
      handedOff: undefined as string | undefined,
    };

    const Consumer = () => {
      seen.current = useChatSurface();
      return null;
    };
    const AppObserver = () => {
      app.artifactsVisible = useRecoilValue(store.artifactsVisibility);
      app.currentArtifactId = useRecoilValue(store.currentArtifactId);
      app.handedOff = useAtomValue(pendingComposerTextByConvoId('continued-chat'));
      return null;
    };
    const Preferences = () => {
      const setEnterToSend = useSetRecoilState(store.enterToSend);
      const setMaximize = useSetRecoilState(store.maximizeChatSpace);
      const setScrollButton = useSetRecoilState(store.showScrollButton);
      const setCurrentArtifactId = useSetRecoilState(store.currentArtifactId);
      React.useEffect(() => {
        setEnterToSend(false);
        setMaximize(true);
        setScrollButton(false);
        setCurrentArtifactId('artifact-1');
      }, [setCurrentArtifactId, setEnterToSend, setMaximize, setScrollButton]);
      return null;
    };

    render(
      <JotaiProvider store={jotaiStore}>
        <RecoilRoot>
          <AppObserver />
          <Preferences />
          <AppChatSurface>
            <Consumer />
          </AppChatSurface>
        </RecoilRoot>
      </JotaiProvider>,
    );
    return { seen, app, jotaiStore };
  };

  it('answers with the reader’s own preferences', () => {
    const { seen } = renderSurface();
    expect(seen.current).toMatchObject({
      enterToSend: false,
      maximizeChatSpace: true,
      showScrollButton: false,
      composerBindings: { shortcutsEnabled: expect.any(Boolean) },
    });
  });

  it('clears the slot the panel is about to take', () => {
    const { seen, app, jotaiStore } = renderSurface();
    expect(app.currentArtifactId).toBe('artifact-1');
    act(() => jotaiStore.set(reviewAtom, { id: 'chat' }));

    act(() => seen.current?.claimForeground());

    expect(app.artifactsVisible).toBe(false);
    expect(app.currentArtifactId).toBeNull();
    expect(jotaiStore.get(reviewAtom)).toBeNull();
  });

  it('hands unsent words to the conversation the host is opening', () => {
    const { seen, app } = renderSurface();

    act(() => seen.current?.handOffComposerText('continued-chat', 'Take this further.'));

    expect(app.handedOff).toBe('Take this further.');
  });
});
