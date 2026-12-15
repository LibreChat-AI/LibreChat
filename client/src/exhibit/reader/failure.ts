/**
 * Tells LibreChat that there is nothing to read here. This page has no translations and cannot
 * reload itself, so LibreChat shows the message and offers to try again.
 */
export function reportFailure(): void {
  window.parent.postMessage({ method: 'exhibit/failed' }, '*');
}
