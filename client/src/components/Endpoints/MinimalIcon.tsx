import { useMemo } from 'react';
import { Feather } from 'lucide-react';
import { getProviderName } from '@librechat/chat';
import { EModelEndpoint } from 'librechat-data-provider';
import { pxToRem, ProviderIcon, useImageLoad, getProviderIconDef } from '@librechat/client';
import type { IconProps } from '~/common';
import { useProviderIcon, resolveFallbackProvider } from '~/hooks/Endpoint';
import useLocalize from '~/hooks/useLocalize';
import { cn } from '~/utils';

/** The art stays at `icon-sm` and never outgrows the wrapper it sits in. */
const maxArtSize = 16;

const MinimalIcon: React.FC<IconProps> = (props) => {
  const {
    size = 30,
    iconURL = '',
    iconClassName,
    error,
    model,
    modelLabel,
    chatGptLabel,
    endpointsConfig,
  } = props;
  const localize = useLocalize();
  const endpoint = typeof props.endpoint === 'string' ? props.endpoint : '';
  const { provider, imageURL } = useProviderIcon({ endpoint, iconURL, endpointsConfig });
  const fallbackProvider = useMemo(
    () =>
      provider ??
      (imageURL != null ? resolveFallbackProvider({ endpoint, endpointsConfig, iconURL }) : null),
    [provider, imageURL, endpoint, endpointsConfig, iconURL],
  );
  const endpointImage = useImageLoad(imageURL);

  const renderWrapper = (icon: React.ReactNode, name: string) => (
    <div
      data-testid="convo-icon"
      title={name}
      aria-hidden="true"
      style={{
        width: pxToRem(size),
        height: pxToRem(size),
      }}
      className={cn(
        'text-text-secondary relative flex shrink-0 items-center justify-center rounded-sm',
        props.className ?? '',
      )}
    >
      {icon}
      {error === true && (
        <span className="border-surface-primary bg-status-error-strong text-text-on-status text-3xs absolute inset-e-0 top-[1.25rem] -me-2 flex h-4 w-4 items-center justify-center rounded-full border">
          !
        </span>
      )}
    </div>
  );

  if (endpoint === EModelEndpoint.agents) {
    return renderWrapper(
      <Feather className="icon-sm" aria-hidden="true" />,
      modelLabel ?? getProviderName(EModelEndpoint.agents, localize),
    );
  }

  const def = getProviderIconDef(fallbackProvider, model);
  const label = modelLabel ?? chatGptLabel;

  if (endpointImage.showImage && endpointImage.src != null) {
    return renderWrapper(
      <img
        key={endpointImage.src}
        ref={endpointImage.imgRef}
        className={cn('icon-sm shrink-0 object-contain', iconClassName)}
        src={endpointImage.src}
        alt={endpoint ? `${endpoint} Icon` : ''}
        onLoad={endpointImage.onLoad}
        onError={endpointImage.onError}
      />,
      label ?? (endpoint || def.label),
    );
  }

  return renderWrapper(
    <ProviderIcon
      provider={provider ?? fallbackProvider}
      model={model}
      size={Math.min(size, maxArtSize)}
      className={iconClassName}
    />,
    label ?? (fallbackProvider != null ? def.label : endpoint || def.label),
  );
};

export default MinimalIcon;
