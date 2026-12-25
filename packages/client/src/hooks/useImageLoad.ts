import { useRef, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import { resolveAppUrl } from 'librechat-data-provider';
import type { RefObject, SyntheticEvent } from 'react';

export type ImageLoadStatus = 'empty' | 'loading' | 'loaded' | 'error';

const SAFE_DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+[;,]/i;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

/**
 * Normalizes a candidate image URL, rejecting empty, whitespace-only, and non-image schemes.
 * Root-relative paths (stored avatars, uploads) get the deployment base so they load under a path prefix.
 */
export function normalizeImageSrc(src?: string | null): string | null {
  if (typeof src !== 'string') {
    return null;
  }
  const trimmed = src.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const schemeMatch = SCHEME_RE.exec(trimmed);
  if (schemeMatch != null) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https' || scheme === 'blob') {
      return trimmed;
    }
    if (scheme === 'data' && SAFE_DATA_IMAGE_RE.test(trimmed)) {
      return trimmed;
    }
    return null;
  }
  return resolveAppUrl(trimmed);
}

type SrcState = {
  src: string;
  status: 'loaded' | 'error';
};

export interface UseImageLoadResult {
  src: string | null;
  status: ImageLoadStatus;
  showImage: boolean;
  isLoaded: boolean;
  hasError: boolean;
  imgRef: RefObject<HTMLImageElement>;
  onLoad: (event: SyntheticEvent<HTMLImageElement>) => void;
  onError: (event: SyntheticEvent<HTMLImageElement>) => void;
}

/**
 * Tracks image load and error state scoped to the active normalized `src`.
 * Resets immediately on source change, ignores stale async events from superseded URLs,
 * and promotes already-cached images (`complete && naturalWidth > 0`) before paint.
 */
export function useImageLoad(rawSrc?: string | null): UseImageLoadResult {
  const src = normalizeImageSrc(rawSrc);
  const imgRef = useRef<HTMLImageElement>(null);
  const activeSrcRef = useRef<string | null>(src);
  activeSrcRef.current = src;

  const [state, setState] = useState<SrcState | null>(null);

  useLayoutEffect(() => {
    if (src == null) {
      return;
    }
    const img = imgRef.current;
    if (img != null && img.getAttribute('src') === src && img.complete && img.naturalWidth > 0) {
      setState((prev) =>
        prev?.src === src && prev.status === 'loaded' ? prev : { src, status: 'loaded' },
      );
    }
  }, [src]);

  useEffect(() => {
    setState((prev) => (prev != null && prev.src !== src ? null : prev));
  }, [src]);

  const onLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (src == null || activeSrcRef.current !== src) {
        return;
      }
      const eventSrc = event.currentTarget.getAttribute('src');
      if (eventSrc != null && eventSrc !== src) {
        return;
      }
      setState((prev) =>
        prev?.src === src && prev.status === 'loaded' ? prev : { src, status: 'loaded' },
      );
    },
    [src],
  );

  const onError = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (src == null || activeSrcRef.current !== src) {
        return;
      }
      const eventSrc = event.currentTarget.getAttribute('src');
      if (eventSrc != null && eventSrc !== src) {
        return;
      }
      setState((prev) =>
        prev?.src === src && prev.status === 'error' ? prev : { src, status: 'error' },
      );
    },
    [src],
  );

  let status: ImageLoadStatus = 'empty';
  if (src != null) {
    status = state?.src === src ? state.status : 'loading';
  }

  return {
    src,
    status,
    showImage: src != null && status !== 'error',
    isLoaded: status === 'loaded',
    hasError: status === 'error',
    imgRef,
    onLoad,
    onError,
  };
}

export default useImageLoad;
