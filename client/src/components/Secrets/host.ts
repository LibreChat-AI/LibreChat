const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const MAX_HOSTS = 10;

/**
 * The host in what a person typed or pasted, such as the address of an API. `null` where there is
 * none that can be allowed: no wildcard, port, IP address or local name. The server decides.
 */
export function toHost(text: string): string | null {
  const typed = text.trim().toLowerCase();
  let host = typed;
  if (typed.includes('/')) {
    try {
      const url = new URL(typed.includes('://') ? typed : `https://${typed}`);
      host = url.host;
    } catch {
      return null;
    }
  }
  const labels = host.split('.');
  const top = labels[labels.length - 1];
  const valid =
    host.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => LABEL.test(label)) &&
    /[a-z]/.test(top) &&
    top !== 'localhost';
  return valid ? host : null;
}
