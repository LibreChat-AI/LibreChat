import { memo, useMemo } from 'react';
import { Feather } from 'lucide-react';
import { EModelEndpoint } from 'librechat-data-provider';
import { cn, pxToRem, TooltipAnchor, ProviderAvatar } from '@librechat/client';
import type { NamedExoticComponent, ReactNode } from 'react';
import type { IconProps } from './types';
import { resolveProviderIcon } from '../../core/icons';

function MessageEndpointIconBody(props: IconProps): ReactNode {
  const {
    error,
    iconURL = '',
    endpoint,
    size = 30,
    model = '',
    agentName,
    endpointsConfig,
  } = props;
  const { provider, imageURL } = useMemo(
    () => resolveProviderIcon({ endpoint, iconURL, endpointsConfig }),
    [endpoint, iconURL, endpointsConfig],
  );

  const agentsIcon = {
    icon: iconURL ? (
      <div className="relative flex h-6 w-6 items-center justify-center">
        <TooltipAnchor
          description={agentName ?? ''}
          style={{
            width: pxToRem(size),
            height: pxToRem(size),
          }}
          className={cn('overflow-hidden', props.className ?? '')}
        >
          <img
            className="avatar-stroke h-full w-full rounded-full object-cover"
            src={iconURL}
            alt={agentName}
            style={{ height: '80', width: '80' }}
          />
        </TooltipAnchor>
      </div>
    ) : (
      <div className="h-6 w-6">
        <div className="avatar-stroke flex h-6 w-6 items-center justify-center overflow-hidden rounded-full">
          <Feather className="text-text-tertiary h-2/3 w-2/3" aria-hidden="true" />
        </div>
      </div>
    ),
    name: endpoint,
  };

  const errorBadge = error === true && (
    <span className="border-surface-primary bg-status-error-strong text-text-on-status text-3xs absolute inset-e-0 top-[1.25rem] -me-2 flex h-3 w-3 items-center justify-center rounded-full border">
      !
    </span>
  );

  if (endpoint === EModelEndpoint.agents) {
    return agentsIcon.icon;
  }

  if (imageURL != null) {
    return (
      <div
        title={endpoint ?? ''}
        style={{
          width: pxToRem(size),
          height: pxToRem(size),
        }}
        className={cn(
          'text-text-primary relative flex h-9 w-9 items-center justify-center rounded-sm p-1',
          props.className ?? '',
        )}
      >
        <div className="h-6 w-6">
          <div className="overflow-hidden rounded-full">
            <img className="h-full w-full object-contain" src={imageURL} alt={`${endpoint} Icon`} />
          </div>
        </div>
        {errorBadge}
      </div>
    );
  }

  return (
    <ProviderAvatar provider={provider} model={model} size={size} className={props.className}>
      {errorBadge}
    </ProviderAvatar>
  );
}

/** An endpoint's icon: an agent's avatar, the endpoint's image, or the provider's. */
const MessageEndpointIcon: NamedExoticComponent<IconProps> = memo(MessageEndpointIconBody);

export default MessageEndpointIcon;
