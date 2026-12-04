import { memo, useMemo } from 'react';
import { Feather } from 'lucide-react';
import { EModelEndpoint, isAssistantsEndpoint } from 'librechat-data-provider';
import {
  cn,
  pxToRem,
  useImageLoad,
  AssistantIcon,
  TooltipAnchor,
  ProviderAvatar,
} from '@librechat/client';
import type { NamedExoticComponent, ReactNode } from 'react';
import type { IconProps } from './types';
import { resolveProviderIcon, resolveFallbackProvider } from '../../core/icons';

function MessageEndpointIconBody(props: IconProps): ReactNode {
  const {
    error,
    iconURL = '',
    endpoint,
    size = 30,
    model = '',
    assistantName,
    agentName,
    endpointsConfig,
  } = props;
  const isAssistant = isAssistantsEndpoint(endpoint);
  const isAgent = endpoint === EModelEndpoint.agents;
  const isEntity = isAssistant || isAgent;

  const { provider, imageURL } = useMemo(
    () => resolveProviderIcon({ endpoint, iconURL, endpointsConfig }),
    [endpoint, iconURL, endpointsConfig],
  );
  const fallbackProvider = useMemo(
    () =>
      provider ??
      (imageURL != null ? resolveFallbackProvider({ endpoint, endpointsConfig, iconURL }) : null),
    [provider, imageURL, endpoint, endpointsConfig, iconURL],
  );

  const entityImage = useImageLoad(isEntity ? iconURL : null);
  const endpointImage = useImageLoad(!isEntity ? imageURL : null);

  const errorBadge = error === true && (
    <span className="border-surface-primary bg-status-error-strong text-text-on-status text-3xs absolute inset-e-0 top-[1.25rem] -me-2 flex h-3 w-3 items-center justify-center rounded-full border">
      !
    </span>
  );

  if (isAssistant) {
    const label = assistantName?.trim() ?? '';
    if (entityImage.showImage && entityImage.src != null) {
      return (
        <div className="relative flex h-6 max-h-full w-6 max-w-full shrink-0 items-center justify-center overflow-hidden rounded-full">
          <TooltipAnchor
            description={label}
            className={cn('h-full w-full overflow-hidden', props.className ?? '')}
          >
            <img
              key={entityImage.src}
              ref={entityImage.imgRef}
              className="avatar-stroke h-full w-full rounded-full object-cover"
              src={entityImage.src}
              alt={label}
              aria-hidden={label === '' ? true : undefined}
              onLoad={entityImage.onLoad}
              onError={entityImage.onError}
            />
          </TooltipAnchor>
        </div>
      );
    }
    return (
      <div className="h-6 max-h-full w-6 max-w-full shrink-0">
        <div
          className="avatar-stroke flex h-full w-full items-center justify-center overflow-hidden rounded-full"
          role={label !== '' ? 'img' : undefined}
          aria-label={label !== '' ? label : undefined}
          aria-hidden={label !== '' ? undefined : true}
        >
          <AssistantIcon tone="tertiary" />
        </div>
      </div>
    );
  }

  if (isAgent) {
    const label = agentName?.trim() ?? '';
    if (entityImage.showImage && entityImage.src != null) {
      return (
        <div className="relative flex h-6 max-h-full w-6 max-w-full shrink-0 items-center justify-center overflow-hidden rounded-full">
          <TooltipAnchor
            description={label}
            className={cn('h-full w-full overflow-hidden', props.className ?? '')}
          >
            <img
              key={entityImage.src}
              ref={entityImage.imgRef}
              className="avatar-stroke h-full w-full rounded-full object-cover"
              src={entityImage.src}
              alt={label}
              aria-hidden={label === '' ? true : undefined}
              onLoad={entityImage.onLoad}
              onError={entityImage.onError}
            />
          </TooltipAnchor>
        </div>
      );
    }
    return (
      <div className="h-6 max-h-full w-6 max-w-full shrink-0">
        <div
          className="avatar-stroke flex h-full w-full items-center justify-center overflow-hidden rounded-full"
          role={label !== '' ? 'img' : undefined}
          aria-label={label !== '' ? label : undefined}
          aria-hidden={label !== '' ? undefined : true}
        >
          <Feather className="text-text-tertiary h-2/3 w-2/3" aria-hidden="true" />
        </div>
      </div>
    );
  }

  if (endpointImage.showImage && endpointImage.src != null) {
    const endpointAlt = endpoint ? `${endpoint} Icon` : '';
    return (
      <div
        title={endpoint ?? ''}
        style={{
          width: pxToRem(size),
          height: pxToRem(size),
        }}
        className={cn(
          'text-text-primary relative flex shrink-0 items-center justify-center rounded-sm p-1',
          props.className ?? '',
        )}
      >
        <div className="h-6 max-h-full w-6 max-w-full">
          <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-full">
            <img
              key={endpointImage.src}
              ref={endpointImage.imgRef}
              className="h-full w-full object-contain"
              src={endpointImage.src}
              alt={endpointAlt}
              aria-hidden={endpointAlt === '' ? true : undefined}
              onLoad={endpointImage.onLoad}
              onError={endpointImage.onError}
            />
          </div>
        </div>
        {errorBadge}
      </div>
    );
  }

  return (
    <ProviderAvatar
      provider={fallbackProvider}
      model={model}
      size={size}
      className={props.className}
    >
      {errorBadge}
    </ProviderAvatar>
  );
}

/** An endpoint's icon: an agent's or assistant's avatar, the endpoint's image, or the provider's. */
const MessageEndpointIcon: NamedExoticComponent<IconProps> = memo(MessageEndpointIconBody);

export default MessageEndpointIcon;
