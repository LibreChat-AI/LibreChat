import {
  ChatPanelComposer,
  ChatPanelHeader,
  ChatPanelHistory,
  ChatPanelMain,
  ChatPanelMessages,
  ChatPanelNew,
  ChatPanelPicker,
  ChatPanelRoot,
  ChatPanelThread,
} from '@librechat/chat/host';
import type { ChatPanelComposerProps, ChatPanelRootProps } from '@librechat/chat/host';

/**
 * The stock panel written out from the parts the package exports, as a host that adds, moves or
 * leaves out something starts. Nothing is changed here, so it has to look and cost the same.
 */
type ComposedProps = Omit<ChatPanelRootProps, 'children'> &
  Pick<ChatPanelComposerProps, 'mentions'>;

export function Composed({ mentions, ...root }: ComposedProps) {
  return (
    <ChatPanelRoot {...root}>
      <ChatPanelHistory />
      <ChatPanelMain>
        <ChatPanelHeader>
          <ChatPanelNew />
          <ChatPanelPicker />
        </ChatPanelHeader>
        <ChatPanelThread>
          <ChatPanelMessages />
          <ChatPanelComposer mentions={mentions} />
        </ChatPanelThread>
      </ChatPanelMain>
    </ChatPanelRoot>
  );
}
