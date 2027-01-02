import { useImageLoad } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import cn from '~/utils/cn';

const SIZES = {
  sm: { box: 'size-9 rounded-md', icon: 'size-4' },
  md: { box: 'size-10 rounded-xl', icon: 'size-5' },
};

/** The square at the start of a row or a card: a picture, or the icon while there is none or it
 *  does not load. */
export default function Picture({
  icon: Icon,
  mark,
  image,
  size = 'md',
}: {
  icon: LucideIcon;
  /** A mark drawn in its own color in place of the icon. */
  mark?: ReactNode;
  image?: string;
  size?: keyof typeof SIZES;
}) {
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(image);
  return (
    <span
      className={cn(
        'bg-surface-tertiary text-text-secondary flex shrink-0 items-center justify-center overflow-hidden',
        SIZES[size].box,
      )}
    >
      {showImage && src != null ? (
        <img
          key={src}
          ref={imgRef}
          src={src}
          alt=""
          aria-hidden="true"
          className="size-full object-cover"
          onLoad={onLoad}
          onError={onError}
        />
      ) : (
        (mark ?? <Icon className={SIZES[size].icon} aria-hidden={true} />)
      )}
    </span>
  );
}
