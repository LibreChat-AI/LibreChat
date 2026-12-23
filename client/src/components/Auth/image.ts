import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveAppUrl } from 'librechat-data-provider';
import type { SyntheticEvent } from 'react';

const SAFE_DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+[;,]/i;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

/**
 * Normalizes an auth image URL, rejecting blank strings and non-image URI schemes
 * such as `javascript:` or `data:text/html`.
 */
export function normalizeAuthImageSrc(rawSrc?: string | null): string | null {
  if (typeof rawSrc !== 'string') {
    return null;
  }
  const trimmed = rawSrc.trim();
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

export interface AuthImageState {
  src: string | null;
  showImage: boolean;
  onError: (event: SyntheticEvent<HTMLImageElement>) => void;
}

/**
 * Tracks source-scoped image failure state for auth surfaces. Switching `rawSrc` immediately
 * clears fallback state for the new URL, clears prior failures so returning to a previously
 * failed URL retries, and ignores stale async error events from superseded sources.
 */
export function useAuthImage(rawSrc?: string | null): AuthImageState {
  const src = normalizeAuthImageSrc(rawSrc);
  const activeSrcRef = useRef<string | null>(src);
  activeSrcRef.current = src;

  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    setFailedSrc((prev) => (prev !== null && prev !== src ? null : prev));
  }, [src]);

  const onError = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (src == null || activeSrcRef.current !== src) {
        return;
      }
      const eventSrc = event.currentTarget.getAttribute('src');
      if (eventSrc != null && eventSrc !== src) {
        return;
      }
      setFailedSrc(src);
    },
    [src],
  );

  return {
    src,
    showImage: src != null && failedSrc !== src,
    onError,
  };
}
