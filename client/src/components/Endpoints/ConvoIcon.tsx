import React, { useMemo } from 'react';
import { Feather } from 'lucide-react';
import { Sparkles, AssistantIcon, ProviderIcon, useImageLoad } from '@librechat/client';
import type * as t from 'librechat-data-provider';
import { ResolvedProviderIcon } from '~/components/Endpoints/ResolvedProviderIcon';
import { useProviderIcon, resolveFallbackProvider } from '~/hooks/Endpoint';
import ConvoIconURL from '~/components/Endpoints/ConvoIconURL';
import { cn, getEntity, getIconEndpoint } from '~/utils';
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
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(agentName ? avatar : null);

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

function AssistantAvatar({
  avatar,
  assistantName,
  className,
  context,
  size,
}: {
  avatar: string;
  assistantName: string;
  className: string;
  context?: 'message' | 'nav' | 'landing' | 'menu-item';
  size?: number;
}) {
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(assistantName ? avatar : null);

  if (assistantName && showImage && src != null) {
    return (
      <img
        key={src}
        ref={imgRef}
        src={src}
        className={entityAvatarClassName}
        alt={assistantName}
        width="80"
        height="80"
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  if (assistantName) {
    return (
      <span
        role="img"
        aria-label={assistantName}
        className="inline-flex h-full w-full items-center justify-center"
      >
        <AssistantIcon className={cn('text-text-secondary', className)} size={size} />
      </span>
    );
  }

  return (
    <Sparkles
      className={cn(context === 'landing' ? 'icon-2xl' : '', className)}
      aria-hidden="true"
    />
  );
}

export default function ConvoIcon({
  conversation,
  endpointsConfig,
  assistantMap,
  agentsMap,
  className = '',
  containerClassName = '',
  context,
  size,
}: {
  conversation: t.TConversation | t.TPreset | null;
  endpointsConfig: t.TEndpointsConfig;
  assistantMap: t.TAssistantsMap | undefined;
  agentsMap: t.TAgentsMap | undefined;
  containerClassName?: string;
  context?: 'message' | 'nav' | 'landing' | 'menu-item';
  className?: string;
  size?: number;
}) {
  const iconURL = conversation?.iconURL ?? '';
  let endpoint = conversation?.endpoint;
  endpoint = getIconEndpoint({ endpointsConfig, iconURL, endpoint });

  const { entity, isAgent, isAssistant } = useMemo(
    () =>
      getEntity({
        endpoint,
        agentsMap,
        assistantMap,
        agent_id: conversation?.agent_id,
        assistant_id: conversation?.assistant_id,
      }),
    [endpoint, conversation?.agent_id, conversation?.assistant_id, agentsMap, assistantMap],
  );

  const name = entity?.name ?? '';
  const avatar = isAgent
    ? (entity as t.Agent | undefined)?.avatar?.filepath
    : ((entity as t.Assistant | undefined)?.metadata?.avatar as string);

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
        assistantAvatar={avatar}
        assistantName={name}
        agentAvatar={avatar}
        agentName={name}
        context={context}
      />
    );
  }

  const artSize = size != null ? Math.round(size * artScale) : undefined;

  const renderArt = () => {
    if (isAgent) {
      return (
        <AgentAvatar avatar={avatar ?? ''} agentName={name} className={className} size={size} />
      );
    }

    if (isAssistant) {
      return (
        <AssistantAvatar
          avatar={avatar ?? ''}
          assistantName={name}
          className={className}
          context={context}
          size={size}
        />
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

  return <div className={containerClassName}>{endpoint !== '' && renderArt()}</div>;
}
