import { useMemo } from 'react';
import { Feather } from 'lucide-react';
import { isAgentsEndpoint } from 'librechat-data-provider';
import { ProviderIcon, useImageLoad } from '@librechat/client';
import { useProtectedImage } from '@librechat/chat/react';
import type * as t from 'librechat-data-provider';
import { ResolvedProviderIcon } from '~/components/Endpoints/ResolvedProviderIcon';
import { useProviderIcon, resolveFallbackProvider } from '~/hooks/Endpoint';
import ConvoIconURL from '~/components/Endpoints/ConvoIconURL';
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
  const image = useProtectedImage(agentName ? avatar : undefined);
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(image.failed ? null : image.url);

  if (agentName && showImage && src != null) {
    return (
      <img
        key={src}
        ref={imgRef}
        src={src}
        className={entityAvatarClassName}
        alt={agentName}
        width="80"
        height="80"
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  if (agentName) {
    return (
      <span
        role="img"
        aria-label={agentName}
        className="inline-flex h-full w-full items-center justify-center"
      >
        <Feather className={className} size={size} aria-hidden="true" />
      </span>
    );
  }

  return <Feather className={cn('icon-2xl', className)} size={size} aria-hidden="true" />;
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
  const fallbackProvider = useMemo(
    () =>
      provider ??
      (imageURL != null ? resolveFallbackProvider({ endpoint, endpointsConfig, iconURL }) : null),
    [provider, imageURL, endpoint, endpointsConfig, iconURL],
  );

  if (isImageURL(iconURL)) {
    return (
      <ConvoIconURL
        iconURL={iconURL}
        modelLabel={conversation?.chatGptLabel ?? conversation?.modelLabel ?? ''}
        provider={fallbackProvider}
        agentAvatar={avatar}
        agentName={name}
        context={context}
      />
    );
  }

  const landing = context === 'landing';
  const className = landing ? 'h-2/3 w-2/3' : '';
  const artSize = size != null ? Math.round(size * artScale) : undefined;

  const renderArt = () => {
    if (isAgent) {
      return (
        <AgentAvatar avatar={avatar ?? ''} agentName={name} className={className} size={size} />
      );
    }

    if (imageURL != null) {
      return (
        <ResolvedProviderIcon
          provider={provider}
          fallbackProvider={fallbackProvider}
          imageURL={imageURL}
          model={conversation?.model}
          size={artSize}
          className={className}
          alt={endpoint ? `${endpoint} Icon` : ''}
        />
      );
    }

    return (
      <ProviderIcon
        provider={provider}
        model={conversation?.model}
        size={artSize}
        className={className}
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
