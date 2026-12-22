import type { ReactElement } from 'react';
import type { ChatPanelMessagesProps } from '../panel/Messages';
import type { ChatPanelComposerProps } from '../panel/Composer';
import type { ChatPanelRootProps } from '../panel/Root';
import { ChatPanelHeader, ChatPanelMain, ChatPanelNew } from '../panel/Layout';
import { ChatPanelMessages } from '../panel/Messages';
import { ChatPanelComposer } from '../panel/Composer';
import { ChatPanelHistory } from '../panel/History';
import { ChatPanelPicker } from '../panel/Picker';
import { ChatPanelThread } from '../panel/Thread';
import { ChatPanelRoot } from '../panel/Root';

export type ChatPanelProps = Omit<ChatPanelRootProps, 'children'> &
  ChatPanelComposerProps & {
    /** The actions each message offers, as `actions` of `ChatPanelMessages`. */
    messageActions?: ChatPanelMessagesProps['actions'];
    /** Whether the reader gets the control back to the newest message, as `scrollButton` of
     *  `ChatPanelMessages`. */
    showScrollButton?: ChatPanelMessagesProps['scrollButton'];
  };

/**
 * An external chat surface with package-owned history, agent selection, transcript and composer,
 * laid out and drawn as LibreChat's chat view. It fills its container, which the host sizes.
 *
 * It is made of the exported parts alone. A host that adds, moves or leaves out something renders
 * the same parts itself.
 */
export function ChatPanel({
  enterToSend,
  mentions,
  placeholder,
  messageActions,
  showScrollButton,
  ...root
}: ChatPanelProps): ReactElement {
  return (
    <ChatPanelRoot {...root}>
      <ChatPanelHistory />
      <ChatPanelMain>
        <ChatPanelHeader>
          <ChatPanelNew />
          <ChatPanelPicker />
        </ChatPanelHeader>
        <ChatPanelThread>
          <ChatPanelMessages actions={messageActions} scrollButton={showScrollButton} />
          <ChatPanelComposer
            enterToSend={enterToSend}
            mentions={mentions}
            placeholder={placeholder}
          />
        </ChatPanelThread>
      </ChatPanelMain>
    </ChatPanelRoot>
  );
}
