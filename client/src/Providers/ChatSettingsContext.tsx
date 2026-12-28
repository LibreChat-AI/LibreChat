import { useState, createContext, useContext } from 'react';
import type { TConversation, TEphemeralAgent } from 'librechat-data-provider';
import type {
  ChatSettings,
  EphemeralAgentState,
  PaneConversationState,
} from '~/hooks/Chat/contract';

/** A pane conversation held by the calling chat alone, for renders with no host pane store. */
function useLocalPaneConversation(): PaneConversationState {
  const [conversation, setConversation] = useState<TConversation | null>(null);
  return { conversation, setConversation };
}

/** Ephemeral agent state held locally for isolated renders with no host store. */
function useLocalEphemeralAgentState(): EphemeralAgentState {
  const [ephemeralAgent, setEphemeralAgent] = useState<TEphemeralAgent | null>(null);
  return { ephemeralAgent, setEphemeralAgent };
}

/** Stock values, used when no host supplies settings (isolated renders and tests). */
export const defaultChatSettings: ChatSettings = {
  duringRunDefaultAction: 'steer',
  setDuringRunDefaultAction: () => undefined,
  resetVisibleArtifacts: () => undefined,
  saveDrafts: true,
  isTemporary: false,
  setIsTemporary: () => undefined,
  getEphemeralAgent: () => null,
  useEphemeralAgentState: useLocalEphemeralAgentState,
  addedConversation: null,
  config: { feedbackEnabled: false, canRenameRunningChat: false },
  auth: {},
  getPaneConversations: () => [],
  usePaneConversation: () => null,
  usePaneConversationState: useLocalPaneConversation,
};

export const ChatSettingsContext = createContext<ChatSettings>(defaultChatSettings);

export const useChatSettings = () => useContext(ChatSettingsContext);
