const MAX_HEIGHT_VH = 0.45;

export function scaleImage({
  originalWidth,
  originalHeight,
  containerRef,
}: {
  originalWidth: number;
  originalHeight: number;
  /** The element whose width the image may fill, as a ref. */
  containerRef: { readonly current: HTMLDivElement | null };
}): { width: string; height: string } {
  const container = containerRef.current;
  if (
    !container ||
    !Number.isFinite(originalWidth) ||
    originalWidth <= 0 ||
    !Number.isFinite(originalHeight) ||
    originalHeight <= 0
  ) {
    return { width: 'auto', height: 'auto' };
  }

  const containerWidth = container.clientWidth;
  const maxHeight = window.innerHeight * MAX_HEIGHT_VH;
  if (
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    !Number.isFinite(maxHeight) ||
    maxHeight <= 0
  ) {
    return { width: 'auto', height: 'auto' };
  }
  const aspectRatio = originalWidth / originalHeight;

  let width = Math.min(originalWidth, containerWidth);
  let height = width / aspectRatio;

  if (height > maxHeight) {
    height = maxHeight;
    width = height * aspectRatio;
  }

  return { width: `${Math.round(width)}px`, height: `${Math.round(height)}px` };
}
