export type ChatMessageSource = 'composer' | 'starter' | 'programmatic';

type Conversation = { conversationId: string };
type Message = Conversation & { messageId?: string };

/** Observations of chat actions. The package does not collect or send analytics. */
export type ChatLifecycle = {
  onSubmit?: (event: Conversation & { source: ChatMessageSource }) => void;
  onReplySettled?: (event: Message & { outcome: 'success' | 'error' | 'aborted' }) => void;
  onCopy?: (event: Message) => void;
  onRegenerate?: (event: Message) => void;
  onStop?: (event: Conversation & { outcome: 'stopped' | 'unaddressable' }) => void;
  onConversationOpened?: (event: Conversation) => void;
  onConversationCreated?: (event: Conversation) => void;
};
