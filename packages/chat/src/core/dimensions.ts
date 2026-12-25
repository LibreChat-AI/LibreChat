export interface ImageDimensions {
  width: number;
  height: number;
}

const MAX_CACHE_ENTRIES = 500;

/** Shared decoded/stored image dimensions keyed by resolved image URL. */
const dimensionCache = new Map<string, ImageDimensions>();

/** Tracks image URLs that have finished decoding so remounts skip the loading skeleton. */
const paintedUrls = new Set<string>();

function parsePositiveDimension(value: unknown): number | undefined {
  let num = NaN;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    num = Number(value);
  }
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

/**
 * Validates an image width/height pair, accepting only finite positive dimensions.
 * Rejects missing, zero, negative, NaN, infinite, and non-numeric metadata.
 */
export function parseImageDimensions(width: unknown, height: unknown): ImageDimensions | undefined {
  const w = parsePositiveDimension(width);
  const h = parsePositiveDimension(height);
  if (w == null || h == null) {
    return undefined;
  }
  return { width: w, height: h };
}

export function getCachedImageDimensions(url: string | undefined): ImageDimensions | undefined {
  if (!url) {
    return undefined;
  }
  return dimensionCache.get(url);
}

export function cacheImageDimensions(
  url: string | undefined,
  width: unknown,
  height: unknown,
): ImageDimensions | undefined {
  if (!url) {
    return undefined;
  }
  const dims = parseImageDimensions(width, height);
  if (!dims) {
    return undefined;
  }
  if (!dimensionCache.has(url) && dimensionCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = dimensionCache.keys().next().value;
    if (oldest !== undefined) {
      dimensionCache.delete(oldest);
    }
  }
  dimensionCache.set(url, dims);
  return dims;
}

export function isImagePainted(url: string | undefined): boolean {
  return Boolean(url && paintedUrls.has(url));
}

export function markImagePainted(url: string | undefined): void {
  if (!url) {
    return;
  }
  if (!paintedUrls.has(url) && paintedUrls.size >= MAX_CACHE_ENTRIES) {
    const oldest = paintedUrls.values().next().value;
    if (oldest !== undefined) {
      paintedUrls.delete(oldest);
    }
  }
  paintedUrls.add(url);
}

/** Test-only: clears shared module-level image dimension and paint caches. */
export function resetImageCaches(): void {
  dimensionCache.clear();
  paintedUrls.clear();
}
