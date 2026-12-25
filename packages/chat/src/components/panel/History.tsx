import type { ReactElement, ReactNode } from 'react';
import { PlaceContext, usePanel } from './context';
import { ChatHistory } from '../pane/ChatHistory';

/** The reader's chats. `children` are drawn after the last one, such as a `ChatPanelLink`. */
export function ChatPanelHistory({ children }: { children?: ReactNode }): ReactElement {
  const { backend, sessionKey, link, view } = usePanel('ChatPanelHistory');
  return (
    /* Bounded, so a long history scrolls in its own band instead of crowding out the chat. */
    <div className="max-h-[40%] shrink-0 overflow-y-auto">
      <ChatHistory
        backend={backend}
        sessionKey={sessionKey}
        conversationId={view.snapshot.conversationId ?? undefined}
        onSelect={link.open}
      >
        {children != null && (
          <PlaceContext.Provider value="history">{children}</PlaceContext.Provider>
        )}
      </ChatHistory>
    </div>
  );
}
