/**
 * Tells LibreChat that there is nothing to read here. This page has no translations and cannot
 * reload itself, so LibreChat shows the message and offers to try again.
 */
export function reportFailure(): void {
  window.parent.postMessage({ method: 'exhibit/failed' }, '*');
}

/** Tells the script that collects such things what is wrong with the file shown here. */
export function reportProblem(message: string): void {
  const { kind, src: filename } = document.getElementById('reader')?.dataset ?? {};
  /** A diagram inside a document counts its lines from its own start. */
  const line = kind === 'diagram' ? /\bline (\d+)/.exec(message)?.[1] : undefined;
  const lineno = Number(line ?? 0);
  window.dispatchEvent(new ErrorEvent('error', { message, filename, lineno }));
}

let isReported = false;

/** Tells LibreChat that there is something to see. It covers this page until then. */
export function reportReady(): void {
  if (!isReported) {
    isReported = true;
    window.parent.postMessage({ method: 'exhibit/ready' }, '*');
    window.dispatchEvent(new Event('exhibit-drawn'));
  }
}
