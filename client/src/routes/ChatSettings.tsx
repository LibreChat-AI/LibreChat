import { useMemo } from 'react';
import { useAtom } from 'jotai';
import { useResetAtom } from 'jotai/utils';
import { useRecoilState, useRecoilValue, useRecoilCallback } from 'recoil';
import { supportsConversationTitleOwnership } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type {
  ChatAuth,
  ChatConfig,
  ChatSettings,
  PaneConversation,
  EphemeralAgentState,
  PaneConversationState,
} from '~/hooks/Chat/contract';
import { ChatTransportContext, defaultChatTransport } from '~/Providers/ChatTransportContext';
import store, { ephemeralAgentByConvoId, useGetEphemeralAgent } from '~/store';
import { ChatSettingsContext } from '~/Providers/ChatSettingsContext';
import { resolveClientLocales } from '~/hooks/useLocalizedConfig';
import { duringRunActionAtom } from '~/store/duringRun';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';

/** Reads the conversation each mounted pane shows from the app's pane store, at call time. */
export function usePaneConversations(): ChatSettings['getPaneConversations'] {
  return useRecoilCallback(
    ({ snapshot }) =>
      (): PaneConversation[] =>
        snapshot
          .getLoadable(store.conversationKeysAtom)
          .getValue()
          .map((index) => ({
            index,
            conversationId:
              snapshot.getLoadable(store.conversationByIndex(index)).getValue()?.conversationId ??
              null,
          })),
    [],
  );
}

/** Subscribes to the conversation a pane shows in the app's pane store. */
export function usePaneConversation(index: string | number) {
  return useRecoilValue(store.conversationByIndex(index));
}

/** Subscribes to and updates a conversation's ephemeral agent in the app's store. */
export function useEphemeralAgentState(conversationId: string): EphemeralAgentState {
  const [ephemeralAgent, setEphemeralAgent] = useRecoilState(
    ephemeralAgentByConvoId(conversationId),
  );
  return useMemo(
    () => ({ ephemeralAgent, setEphemeralAgent }),
    [ephemeralAgent, setEphemeralAgent],
  );
}

/** A pane's conversation and setter in the app's pane store, registering the pane's key. */
export function usePaneConversationState(index: string | number): PaneConversationState {
  const { conversation, setConversation } = store.useCreateConversationAtom(index);
  return useMemo(() => ({ conversation, setConversation }), [conversation, setConversation]);
}

/** Supplies the chat's app-global preferences from the app's own settings store, the deployment
 *  config and signed-in account from the app's queries, and the transport its turns run over. */
export default function ChatSettingsProvider({ children }: { children: ReactNode }) {
  const [duringRunDefaultAction, setDuringRunDefaultAction] = useAtom(duringRunActionAtom);
  const resetVisibleArtifacts = useResetAtom(store.visibleArtifacts);
  const saveDrafts = useRecoilValue<boolean>(store.saveDrafts);
  const rawLang = useRecoilValue(store.lang);
  const lang = useMemo(() => resolveClientLocales(rawLang), [rawLang]);
  const [isTemporary, setIsTemporary] = useRecoilState<boolean>(store.isTemporary);
  const getEphemeralAgent = useGetEphemeralAgent();
  const addedConversation = useRecoilValue(store.conversationByKeySelector(1));
  const { data: startupConfig, isFetched: startupConfigLoaded } = useGetStartupConfig();
  const { user, token, isAuthenticated } = useAuthContext();

  const config = useMemo<ChatConfig>(() => {
    const ui = startupConfig?.interface;
    return {
      retentionMode: ui?.retentionMode,
      feedbackEnabled: startupConfig != null && ui?.feedback !== false,
      canRenameRunningChat: supportsConversationTitleOwnership(startupConfig),
      modelSpecs: startupConfig?.modelSpecs?.list,
      queuedSendLockTimeoutMs: ui?.queuedSendLockTimeoutMs,
      queuedTurnReconciliationTimeoutMs: ui?.queuedTurnReconciliationTimeoutMs,
      steerArmConfirmationTimeoutMs: ui?.steerArmConfirmationTimeoutMs,
      loaded: startupConfigLoaded,
      balanceEnabled: startupConfig?.balance?.enabled ?? false,
      sideChat: startupConfig != null && ui?.sideChat !== false,
    };
  }, [startupConfig, startupConfigLoaded]);
  const auth = useMemo<ChatAuth>(
    () => ({ user, token, isAuthenticated }),
    [user, token, isAuthenticated],
  );
  const getPaneConversations = usePaneConversations();

  const settings = useMemo<ChatSettings>(
    () => ({
      duringRunDefaultAction,
      setDuringRunDefaultAction,
      resetVisibleArtifacts,
      saveDrafts,
      lang,
      isTemporary,
      setIsTemporary,
      getEphemeralAgent,
      useEphemeralAgentState,
      addedConversation,
      config,
      auth,
      getPaneConversations,
      usePaneConversation,
      usePaneConversationState,
    }),
    [
      duringRunDefaultAction,
      setDuringRunDefaultAction,
      resetVisibleArtifacts,
      saveDrafts,
      lang,
      isTemporary,
      setIsTemporary,
      getEphemeralAgent,
      addedConversation,
      config,
      auth,
      getPaneConversations,
    ],
  );

  return (
    <ChatTransportContext.Provider value={defaultChatTransport}>
      <ChatSettingsContext.Provider value={settings}>{children}</ChatSettingsContext.Provider>
    </ChatTransportContext.Provider>
  );
}
