import { useImageLoad } from '@librechat/client';
import { useProtectedImage } from '@librechat/chat/react';
import type { ReactNode } from 'react';

interface SelectedModelAvatarProps {
  src: string;
  fallback: ReactNode;
}

export default function SelectedModelAvatar({ src, fallback }: SelectedModelAvatarProps) {
  const image = useProtectedImage(src);
  const {
    src: resolvedSrc,
    showImage,
    imgRef,
    onLoad,
    onError,
  } = useImageLoad(image.failed ? null : image.url);

  if (!showImage || resolvedSrc == null) {
    return <>{fallback}</>;
  }

  return (
    <div className="h-5 w-5 shrink-0 overflow-hidden rounded-full">
      <img
        key={resolvedSrc}
        ref={imgRef}
        src={resolvedSrc}
        alt=""
        aria-hidden="true"
        className="h-full w-full object-cover"
        onLoad={onLoad}
        onError={onError}
      />
    </div>
  );
}
