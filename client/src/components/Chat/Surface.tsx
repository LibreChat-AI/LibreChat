import { useCallback, useMemo } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { useRecoilValue, useResetRecoilState, useSetRecoilState } from 'recoil';
import { ChatSurfaceProvider, pendingComposerTextByConvoId } from '@librechat/chat/react';
import type { ChatSurface } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import useComposerBindings from '~/hooks/Input/useComposerBindings';
import { reviewAtom } from './Work/state';
import store from '~/store';

/**
 * The application's adapter for {@link ChatSurface}. Every preference and
 * shell command the chat surface consumes is resolved here, in host territory,
 * so the feature below never reaches into the app store for them.
 */
export default function AppChatSurface({ children }: { children: ReactNode }) {
  const enterToSend = useRecoilValue(store.enterToSend);
  const maximizeChatSpace = useRecoilValue(store.maximizeChatSpace);
  const showScrollButton = useRecoilValue(store.showScrollButton);
  const composerBindings = useComposerBindings();
  const setArtifactsVisible = useSetRecoilState(store.artifactsVisibility);
  const resetCurrentArtifactId = useResetRecoilState(store.currentArtifactId);
  const setReview = useSetAtom(reviewAtom);
  const jotaiStore = useStore();
  const handOffComposerText = useCallback(
    (conversationId: string, text: string) =>
      jotaiStore.set(pendingComposerTextByConvoId(conversationId), text),
    [jotaiStore],
  );

  const value = useMemo<ChatSurface>(
    () => ({
      enterToSend,
      maximizeChatSpace,
      showScrollButton,
      composerBindings,
      /** The artifacts panel, the changes and the subagent panel share one slot. */
      claimForeground: () => {
        setReview(null);
        resetCurrentArtifactId();
        setArtifactsVisible(false);
      },
      handOffComposerText,
    }),
    [
      composerBindings,
      enterToSend,
      handOffComposerText,
      maximizeChatSpace,
      resetCurrentArtifactId,
      setArtifactsVisible,
      setReview,
      showScrollButton,
    ],
  );

  return <ChatSurfaceProvider value={value}>{children}</ChatSurfaceProvider>;
}
