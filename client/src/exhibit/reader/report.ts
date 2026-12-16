/**
 * Tells LibreChat that there is nothing to read here. This page has no translations and cannot
 * reload itself, so LibreChat shows the message and offers to try again.
 */
export function reportFailure(): void {
  window.parent.postMessage({ method: 'exhibit/failed' }, '*');
}

let isReported = false;

/** Tells LibreChat that there is something to see. It covers this page until then. */
export function reportReady(): void {
  if (!isReported) {
    isReported = true;
    window.parent.postMessage({ method: 'exhibit/ready' }, '*');
  }
}
