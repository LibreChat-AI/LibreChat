/** Why the browser's own speech recognition cannot be used. */
export type BrowserSTTBlock = 'api' | 'brave' | 'arc' | 'failed';

/**
 * Brave and Arc ship `webkitSpeechRecognition`, but Chromium's recognizer reaches
 * Google's speech service, which those builds do not have, so a take ends with a
 * `network` error. Feature detection cannot see that, so they are named:
 * - Brave defines `navigator.brave` (its documented detection hook).
 * - Arc sets `--arc-palette-*` custom properties on the page's root element. This is
 *   not a documented API and Arc may change it; a miss only means the mic stays
 *   enabled, and a failed take is then caught at runtime (see `useBrowserSTTBlock`).
 * Other Chromium forks are left to that runtime check rather than sniffed by user agent.
 */
export function getBrowserSTTBlock(): BrowserSTTBlock | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const w = window as Window & { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  if (w.SpeechRecognition == null && w.webkitSpeechRecognition == null) {
    return 'api';
  }
  if ((navigator as Navigator & { brave?: unknown }).brave != null) {
    return 'brave';
  }
  if (getComputedStyle(document.documentElement).getPropertyValue('--arc-palette-title') !== '') {
    return 'arc';
  }
  return null;
}
