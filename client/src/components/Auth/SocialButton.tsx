import React from 'react';
import { useImageLoad } from '@librechat/client';

function SocialProviderLogo({
  imageUrl,
  FallbackIcon,
}: {
  imageUrl: string;
  FallbackIcon: React.ComponentType;
}) {
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(imageUrl);

  if (showImage && src != null) {
    return (
      <img
        key={src}
        ref={imgRef}
        src={src}
        alt=""
        aria-hidden="true"
        className="h-5 w-5 shrink-0 object-contain"
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  return <FallbackIcon />;
}

interface SocialButtonProps {
  id: string;
  enabled?: boolean;
  serverDomain?: string;
  oauthPath: string;
  Icon: React.ComponentType;
  imageUrl?: string;
  label?: string;
}

const SocialButton = ({
  id,
  enabled,
  serverDomain,
  oauthPath,
  Icon,
  imageUrl,
  label,
}: SocialButtonProps) => {
  if (!enabled) {
    return null;
  }

  return (
    <div className="mt-2 flex gap-x-2">
      <a
        aria-label={`${label ?? ''}`}
        className="border-border-light bg-surface-primary text-text-primary hover:bg-surface-tertiary flex w-full items-center gap-3 rounded-2xl border px-5 py-3 transition-colors duration-200"
        href={`${serverDomain}/oauth/${oauthPath}`}
        data-testid={id}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          {imageUrl ? <SocialProviderLogo imageUrl={imageUrl} FallbackIcon={Icon} /> : <Icon />}
        </span>
        <p className="min-w-0 text-start">{label}</p>
      </a>
    </div>
  );
};

export default SocialButton;
