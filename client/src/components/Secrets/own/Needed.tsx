import { useMemo } from 'react';
import type { ContentPartsProps } from '@librechat/chat/components';
import { useOptionalMessagesConversation } from '~/Providers/MessagesViewContext';
import { findNeeded } from './find';
import Card from './Card';

/** The values of their own that a person can add after a reply that had to do without them. */
export default function Needed({ content }: Pick<ContentPartsProps, 'content'>) {
  const { conversation } = useOptionalMessagesConversation();
  const agentId = conversation?.agent_id ?? '';
  const needed = useMemo(() => findNeeded(content, agentId), [content, agentId]);
  return needed.map((item) => item.agentId && <Card key={item.agentId} {...item} />);
}
