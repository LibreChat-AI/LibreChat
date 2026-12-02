import React from 'react';
import { Feather } from 'lucide-react';
import { ProviderIcon } from '@librechat/client';
import { isAgentsEndpoint } from 'librechat-data-provider';
import type * as t from 'librechat-data-provider';
import ConvoIconURL from '~/components/Endpoints/ConvoIconURL';
import { useProviderIcon } from '~/hooks/Endpoint';
import { cn, getIconEndpoint } from '~/utils';
import { isImageURL } from '~/utils/icons';

/** Callers frame the mark at two thirds of the round container around it. */
const artScale = 2 / 3;

const entityAvatarClassName = 'bg-avatar-placeholder h-full w-full rounded-full object-cover';

function AgentAvatar({
  avatar,
  agentName,
  className,
  size,
}: {
  avatar: string;
  agentName: string;
  className: string;
  size?: number;
}) {
  if (agentName && avatar) {
    return (
      <img src={avatar} className={entityAvatarClassName} alt={agentName} width="80" height="80" />
    );
  }

  return <Feather className={cn(agentName === '' ? 'icon-2xl' : '', className)} size={size} />;
}

export default function ConvoIcon({
  conversation,
  endpointsConfig,
  agentsMap,
  context,
  size,
}: {
  conversation: t.TConversation | t.TPreset | null;
  endpointsConfig: t.TEndpointsConfig;
  agentsMap: t.TAgentsMap | undefined;
  context?: 'message' | 'nav' | 'landing' | 'menu-item';
  size?: number;
}) {
  const iconURL = conversation?.iconURL ?? '';
  let endpoint = conversation?.endpoint;
  endpoint = getIconEndpoint({ endpointsConfig, iconURL, endpoint });

  const isAgent = isAgentsEndpoint(endpoint);
  const agent = isAgent ? agentsMap?.[conversation?.agent_id ?? ''] : undefined;
  const name = agent?.name ?? '';
  const avatar = agent?.avatar?.filepath;
  const { provider, imageURL } = useProviderIcon({ endpoint, endpointsConfig, iconURL });

  if (isImageURL(iconURL)) {
    return (
      <ConvoIconURL
        iconURL={iconURL}
        modelLabel={conversation?.chatGptLabel ?? conversation?.modelLabel ?? ''}
        provider={provider}
        agentAvatar={avatar}
        agentName={name}
        context={context}
      />
    );
  }

  const landing = context === 'landing';
  const className = landing ? 'h-2/3 w-2/3' : '';
  const renderArt = () => {
    if (isAgent) {
      return (
        <AgentAvatar avatar={avatar ?? ''} agentName={name} className={className} size={size} />
      );
    }

    if (imageURL != null) {
      return <img src={imageURL} alt={`${endpoint} Icon`} className={className} />;
    }

    return (
      <ProviderIcon
        provider={provider}
        model={conversation?.model}
        size={size != null ? Math.round(size * artScale) : undefined}
      />
    );
  };

  return (
    <div
      className={
        landing
          ? 'bg-presentation text-text-primary relative flex h-full items-center justify-center rounded-full'
          : undefined
      }
    >
      {endpoint !== '' && renderArt()}
    </div>
  );
}
