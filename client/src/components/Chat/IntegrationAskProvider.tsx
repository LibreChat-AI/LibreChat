import type { ReactNode } from 'react';
import { ChatContext, useChatContext } from '~/Providers/ChatContext';
import useIntegrationChat from '~/hooks/Chat/useIntegrationChat';

/**
 * Re-provides the pane's chat contract with the integration wiring applied, so every
 * component below that sends, regenerates or stops through `useChatContext` reaches the
 * `/gmail`, `/sheets` and `/youtube` handlers first.
 */
export default function IntegrationAskProvider({ children }: { children: ReactNode }) {
  const chat = useChatContext();
  const integrationChat = useIntegrationChat(chat);
  return <ChatContext.Provider value={integrationChat}>{children}</ChatContext.Provider>;
}
