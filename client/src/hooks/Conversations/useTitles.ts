import { useRecoilCallback } from 'recoil';
import { SIDE_CHAT_PANE } from '@librechat/chat/react';
import type { TConversation } from 'librechat-data-provider';
import type { TitleAppliedHandler } from '~/data-provider/SSE/queries';
import { useSignedInTransport } from '~/Providers/ChatTransportContext';
import { useTitleGeneration } from '~/data-provider';
import store from '~/store';

/** Subscribes to title updates over the signed-in transport and keeps open chat panes in sync. */
export default function useConversationTitles(enabled: boolean): void {
  const applyToOpenChat = useRecoilCallback(
    ({ set }) =>
      ((conversationId, titleState) => {
        const merge = (current: TConversation | null): TConversation | null => {
          if (current?.conversationId !== conversationId) {
            return current;
          }
          if (
            current.titleSetByUser === true &&
            (titleState.titleSetByUser !== true ||
              (current.titleRevision ?? 0) > (titleState.titleRevision ?? 0))
          ) {
            return current;
          }
          return { ...current, ...titleState };
        };
        set(store.conversationByIndex(0), merge);
        set(store.conversationByIndex(SIDE_CHAT_PANE), merge);
      }) satisfies TitleAppliedHandler,
    [],
  );
  useTitleGeneration(enabled, useSignedInTransport(), applyToOpenChat);
}
