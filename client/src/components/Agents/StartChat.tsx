import { Button } from '@librechat/client';
import { useNavigate } from 'react-router-dom';
import { MessageSquarePlus } from 'lucide-react';
import { EModelEndpoint } from 'librechat-data-provider';
import { useMarketplaceHost } from './MarketplaceContext';
import { useLocalize } from '~/hooks';

export function chatLocation(agentId: string, prompt?: string) {
  const params = new URLSearchParams({ endpoint: EModelEndpoint.agents, agent_id: agentId });
  if (prompt) {
    params.set('prompt', prompt);
  }
  return { pathname: '/c/new', search: `?${params.toString()}` };
}

export function useStartChat(agentId: string) {
  const navigate = useNavigate();
  const { resetNewConversation } = useMarketplaceHost();
  return (prompt?: string) => {
    // The route applies the agent but keeps added conversations and the last new-chat transcript.
    resetNewConversation();
    navigate(chatLocation(agentId, prompt));
  };
}

export default function StartChat({
  agentId,
  disabled,
  className,
}: {
  agentId: string;
  disabled?: boolean;
  className?: string;
}) {
  const localize = useLocalize();
  const start = useStartChat(agentId);
  return (
    <Button
      className={className}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) {
          start();
        }
      }}
    >
      <MessageSquarePlus className="size-theme-icon" aria-hidden="true" />
      {localize('com_agents_start_chat')}
    </Button>
  );
}
