import { test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

/** A request to an outside service whose latest answer was a failure, or that got none. */
export type Miss = { url: string; reason: string };

/** How many requests a skip names; the rest are counted. */
const LIMIT = 5;

/** The address without its query, which can carry a token and adds nothing to a skip reason. */
function address(url: string): string {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

/**
 * Records what a service the run does not own (a hosted bundler, a package CDN) answered, for a
 * spec whose page reaches it. `hosts` matches the host names the assertion cannot hold without.
 * Call it before the page makes those requests; the returned function lists the requests that
 * are unanswered at that moment.
 *
 * Name the hosts narrowly. A page also calls hosts it does not wait on, such as a telemetry
 * collector, and a failure there says nothing about why an assertion failed: counting it would
 * turn a regression into a skip. A needed host left out only keeps today's failure.
 *
 * A request is a miss while its latest answer is a 4xx or 5xx, a network failure, or nothing at
 * all, so a retry the page won clears the earlier failure. A request the page itself cancelled
 * (`net::ERR_ABORTED`, as when a frame reloads) is not the service's failure and is left out.
 * Frames and their workers report through the page, so a preview iframe is covered.
 */
export function watchUpstream(page: Page, hosts: RegExp): () => Miss[] {
  const pending = new Set<Request>();
  const failed = new Map<string, string>();
  const outside = (request: Request) => hosts.test(new URL(request.url()).hostname);

  page.on('request', (request) => {
    if (outside(request)) {
      pending.add(request);
    }
  });
  page.on('response', (response) => {
    if (!outside(response.request())) {
      return;
    }
    if (response.status() >= 400) {
      failed.set(response.url(), `HTTP ${response.status()}`);
      return;
    }
    failed.delete(response.url());
  });
  page.on('requestfinished', (request) => {
    pending.delete(request);
  });
  page.on('requestfailed', (request) => {
    if (!pending.delete(request)) {
      return;
    }
    const reason = request.failure()?.errorText ?? 'failed';
    if (reason !== 'net::ERR_ABORTED') {
      failed.set(request.url(), reason);
    }
  });

  return () => {
    const misses = new Map<string, string>();
    for (const [url, reason] of failed) {
      misses.set(address(url), reason);
    }
    for (const request of pending) {
      const url = address(request.url());
      if (!misses.has(url)) {
        misses.set(url, 'no response');
      }
    }
    return [...misses].map(([url, reason]) => ({ url, reason }));
  };
}

/**
 * Ends the running test as skipped because `service`, which the run does not own, left `misses`
 * unanswered. The reason is the skip's description in the report, and in GitHub Actions a
 * warning on the run as well, so a skip that keeps happening is seen.
 *
 * Only for an assertion that cannot hold without the service, and only with misses in hand: a
 * failure with every request to the service answered is the app's and must stay a failure.
 */
export function skipUpstream(service: string, misses: Miss[]): void {
  const named = misses.slice(0, LIMIT).map(({ url, reason }) => `${reason} ${url}`);
  const rest = misses.length - named.length;
  const description =
    `${service} left ${misses.length} request(s) unanswered: ${named.join(', ')}` +
    (rest > 0 ? `, and ${rest} more` : '');

  if (process.env.GITHUB_ACTIONS === 'true') {
    /** A workflow command reads `%` as the start of an escape and ends at the line break. */
    const message = `${test.info().title}: ${description}`
      .replace(/%/g, '%25')
      .replace(/\r?\n/g, ' ');
    console.log(`::warning title=E2E test skipped for an outside service::${message}`);
  }
  test.skip(true, description);
}
