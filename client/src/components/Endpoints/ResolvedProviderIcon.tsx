import { ProviderIcon, useImageLoad } from '@librechat/client';
import type { ProviderId } from 'librechat-data-provider';
import { cn } from '~/utils';

export function ResolvedProviderIcon({
  provider,
  fallbackProvider,
  imageURL,
  size = 20,
  className,
  model,
  alt = '',
}: {
  provider?: ProviderId | null;
  fallbackProvider?: ProviderId | null;
  imageURL?: string | null;
  size?: number;
  className?: string;
  model?: string | null;
  alt?: string;
}) {
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(imageURL);

  if (showImage && src != null) {
    return (
      <img
        key={src}
        ref={imgRef}
        src={src}
        alt={alt}
        aria-hidden={alt === '' ? true : undefined}
        width={size}
        height={size}
        className={cn('shrink-0 object-contain', className)}
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  return (
    <ProviderIcon
      provider={provider ?? fallbackProvider}
      model={model}
      size={size}
      className={className}
    />
  );
}
