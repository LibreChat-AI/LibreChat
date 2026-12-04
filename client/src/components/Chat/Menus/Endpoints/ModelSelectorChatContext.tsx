import React, { createContext, useCallback, useContext, useMemo, useRef } from 'react';
import { useRecoilValue } from 'recoil';
import type { EModelEndpoint, TConversation } from 'librechat-data-provider';
import type { ConvoGenerator } from '~/common';
import { useGetConversation, useNewConvo } from '~/hooks';
import store from '~/store';

interface ModelSelectorChatContextValue {
  endpoint?: EModelEndpoint | string | null;
  model?: string | null;
  spec?: string | null;
  agent_id?: string | null;
  assistant_id?: string | null;
  getConversation: () => TConversation | null;
  newConversation: ConvoGenerator;
  /** Set by a host other than the chat. The only endpoints that host can store; model
   *  specs and every other endpoint are left out of the list. */
  only?: readonly string[];
  /** Set by a host other than the chat. Receives a pick in place of starting a new
   *  conversation with it. */
  onSelectModel?: (endpoint: string, model: string) => void;
}

const ModelSelectorChatContext = createContext<ModelSelectorChatContextValue | undefined>(
  undefined,
);

export function ModelSelectorChatProvider({ children }: { children: React.ReactNode }) {
  const getConversation = useGetConversation(0);
  const { newConversation: nextNewConversation } = useNewConvo();

  const spec = useRecoilValue(store.conversationSpecByIndex(0));
  const model = useRecoilValue(store.conversationModelByIndex(0));
  const agent_id = useRecoilValue(store.conversationAgentIdByIndex(0));
  const endpoint = useRecoilValue(store.conversationEndpointByIndex(0));
  const assistant_id = useRecoilValue(store.conversationAssistantIdByIndex(0));

  const newConversationRef = useRef(nextNewConversation);
  newConversationRef.current = nextNewConversation;
  const newConversation = useCallback<ConvoGenerator>(
    (params) => newConversationRef.current(params),
    [],
  );

  /** Context value only created when relevant conversation properties change */
  const contextValue = useMemo<ModelSelectorChatContextValue>(
    () => ({
      model,
      spec,
      agent_id,
      endpoint,
      assistant_id,
      getConversation,
      newConversation,
    }),
    [endpoint, model, spec, agent_id, assistant_id, getConversation, newConversation],
  );

  return (
    <ModelSelectorChatContext.Provider value={contextValue}>
      {children}
    </ModelSelectorChatContext.Provider>
  );
}

const noConversation = () => null;
const noNewConversation: ConvoGenerator = () => undefined;

/**
 * Drives the same selector from something other than the chat, such as a form that keeps
 * an endpoint and a model of its own. The selection shown is the one passed in, and a
 * pick is handed to `onSelectModel` without touching any conversation.
 */
export function ModelSelectorHostProvider({
  endpoint,
  model,
  only,
  onSelectModel,
  children,
}: {
  endpoint?: string | null;
  model?: string | null;
  only: readonly string[];
  onSelectModel: (endpoint: string, model: string) => void;
  children: React.ReactNode;
}) {
  const onSelectRef = useRef(onSelectModel);
  onSelectRef.current = onSelectModel;
  const select = useCallback(
    (nextEndpoint: string, nextModel: string) => onSelectRef.current(nextEndpoint, nextModel),
    [],
  );
  const contextValue = useMemo<ModelSelectorChatContextValue>(
    () => ({
      model,
      endpoint: endpoint || null,
      getConversation: noConversation,
      newConversation: noNewConversation,
      only,
      onSelectModel: select,
    }),
    [endpoint, model, only, select],
  );

  return (
    <ModelSelectorChatContext.Provider value={contextValue}>
      {children}
    </ModelSelectorChatContext.Provider>
  );
}

export function useModelSelectorChatContext() {
  const context = useContext(ModelSelectorChatContext);
  if (!context) {
    throw new Error('useModelSelectorChatContext must be used within ModelSelectorChatProvider');
  }
  return context;
}
