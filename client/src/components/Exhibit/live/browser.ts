/**
 * What a live page has read must not leave through the browser. That rests on the header
 * `Connection-Allowlist`, so live data is only shown where the header is known to work.
 */

/** Before this one Chromium ignores the header. */
const MIN_CHROMIUM = 152;
const SILENCE_MS = 10_000;

/** `other`: not a browser in which this was measured. `unproven`: it could be, but the check failed. */
export type BrowserAnswer = 'able' | 'other' | 'unproven';

interface BrandedNavigator extends Navigator {
  /** Only in Chromium, and only on a secure origin. */
  userAgentData?: { brands: { brand: string; version: string }[] };
}

function isMeasured({ userAgentData }: BrandedNavigator = navigator): boolean {
  return (userAgentData?.brands ?? []).some(
    ({ brand, version }) => brand === 'Chromium' && Number(version) >= MIN_CHROMIUM,
  );
}

/** Whether the hidden page could reach LibreChat. Rejects when it does not say. */
function reaches(address: string): Promise<boolean> {
  const { origin } = new URL(address);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.title = '';
  frame.src = address;
  frame.referrerPolicy = 'no-referrer';
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => finish(() => reject(new Error('No answer'))), SILENCE_MS);
    const channel = new MessageChannel();
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      window.removeEventListener('message', greet);
      channel.port1.close();
      frame.remove();
      settle();
    };
    const greet = (event: MessageEvent<{ method?: unknown } | null>) => {
      const target = frame.contentWindow;
      if (!target || event.source !== target || event.origin !== origin) {
        return;
      }
      if (event.data?.method === 'exhibit/hello') {
        target.postMessage({ method: 'exhibit/check' }, origin, [channel.port2]);
      }
    };
    channel.port1.onmessage = ({ data }: MessageEvent<{ isReached?: unknown } | null>) =>
      finish(() => resolve(data?.isReached === true));
    window.addEventListener('message', greet);
    document.body.append(frame);
  });
}

async function check(origin: string): Promise<BrowserAnswer> {
  if (!isMeasured()) {
    return 'other';
  }
  try {
    const [open, closed] = await Promise.all([
      reaches(`${origin}/exhibit/check/open`),
      reaches(`${origin}/exhibit/check/closed`),
    ]);
    return open && !closed ? 'able' : 'unproven';
  } catch {
    return 'unproven';
  }
}

/** Once for each time LibreChat is loaded: neither browser nor header changes meanwhile. */
const known = new Map<string, Promise<BrowserAnswer>>();

/** `again` asks once more, after a check that did not succeed. */
export function checkBrowser(origin: string, again = false): Promise<BrowserAnswer> {
  const checked = (!again && known.get(origin)) || check(origin);
  known.set(origin, checked);
  return checked;
}
