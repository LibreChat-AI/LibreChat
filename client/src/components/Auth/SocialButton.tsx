import React from 'react';
import { Button, useImageLoad } from '@librechat/client';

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
  /** Shown in place of `label` in the two-column grid; `label` stays the accessible name. */
  name?: string;
}

const SocialButton = ({
  id,
  enabled,
  serverDomain,
  oauthPath,
  Icon,
  imageUrl,
  label,
  name,
}: SocialButtonProps) => {
  if (!enabled) {
    return null;
  }

  return (
    <Button asChild variant="provider" size="auth" shape="soft" className="w-full min-w-0">
      <a aria-label={label} href={`${serverDomain}/oauth/${oauthPath}`} data-testid={id}>
        <span className="flex size-5 shrink-0 items-center justify-center">
          {imageUrl ? <SocialProviderLogo imageUrl={imageUrl} FallbackIcon={Icon} /> : <Icon />}
        </span>
        <span className="truncate">{name ?? label}</span>
      </a>
    </Button>
  );
};

export default SocialButton;
