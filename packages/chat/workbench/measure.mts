/**
 * Measures the chat in Chromium, view by view, and always finishes.
 *
 *   npm run measure                       every view, into workbench/.cache/runs/latest
 *   npm run measure -- --only streaming   the views whose name starts with this
 *   npm run measure -- --out <directory>  where report.json and the screenshots go
 *   npm run measure -- --compare          also print what moved since the stored baseline
 *   npm run measure -- --against <file>   the report --compare reads in its place
 *   npm run measure -- --save             store this run as the baseline
 *   npm run measure -- --hang <view>      lock that view's page up, to see the run survive it
 *   npm run measure -- --deadline <ms>    how long one view may take
 *   npm run measure -- --limit <ms>       how long the whole run may take
 *
 * The page is built for production with React's profiling renderer and served from here. One
 * browser draws one view at a time. A view that passes its deadline is marked `timeout`, its
 * browser is killed and the next view gets a new one; a run that passes its own deadline stops.
 * The report is written after every view, so a run cut short leaves what it has. The exit code
 * is 0 only when every view was measured and, with `--compare`, no strict count rose.
 */

import { cpus } from 'node:os';
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { build, preview } from 'vite';
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import type { Browser, BrowserServer } from '@playwright/test';
import type { PageReport, RunReport, ViewReport } from './report.mts';
import type { Entry, View } from './view.mts';
import { formatView, frames } from './view.mts';
import { compareRuns, printMoves } from './compare.mts';
import { prepare } from './prepare.mts';

const VIEW_MS = 20_000;
const RUN_MS = 210_000;
const KILL_MS = 5_000;
const BASELINE = join(import.meta.dirname, 'baseline.json');

const { values: options } = parseArgs({
  options: {
    only: { type: 'string' },
    out: { type: 'string', default: join(import.meta.dirname, '.cache/runs/latest') },
    compare: { type: 'boolean', default: false },
    against: { type: 'string', default: BASELINE },
    save: { type: 'boolean', default: false },
    hang: { type: 'string' },
    deadline: { type: 'string', default: String(VIEW_MS) },
    limit: { type: 'string', default: String(RUN_MS) },
  },
});

const base: Partial<View> = { speed: 'fast', bar: false };

const looks: Record<string, Partial<View>> = {
  dark: { mode: 'dark' },
  reference: { theme: 'reference' },
  'reference-dark': { theme: 'reference', mode: 'dark' },
  'host-after': { layer: 'after' },
};

/** Every scenario in every frame, then the looks and the hand-made panel for those that ask. */
function viewsOf(entries: Entry[]): Record<string, Partial<View>> {
  const views: Record<string, Partial<View>> = {};
  for (const { name: scenario } of entries) {
    for (const frame of frames) views[`${scenario}-${frame}`] = { ...base, scenario, frame };
  }
  for (const { name: scenario } of entries.filter((entry) => entry.looks)) {
    for (const [look, over] of Object.entries(looks)) {
      views[`${scenario}-panel-${look}`] = { ...base, scenario, ...over };
    }
  }
  for (const { name: scenario } of entries.filter((entry) => entry.composed)) {
    views[`${scenario}-panel-composed`] = { ...base, scenario, panel: 'composed' };
  }
  return views;
}

const out = resolve(options.out);
const started = Date.now();
const report: RunReport = {
  startedAt: new Date(started).toISOString(),
  machine: `${process.platform}, ${cpus()[0]?.model.trim()}, ${cpus().length} threads`,
  status: 'partial',
  ms: 0,
  views: {},
};

function write(): void {
  report.ms = Date.now() - started;
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}

class Late extends Error {}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Late(`Not finished after ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

type Chrome = { server: BrowserServer; browser: Browser };

async function launch(): Promise<Chrome> {
  const server = await chromium.launchServer();
  return { server, browser: await chromium.connect(server.wsEndpoint()) };
}

/** Ends the browser's processes. Closing one politely waits for a page that may be stuck. */
const kill = ({ server }: Chrome): Promise<void> =>
  within(server.kill(), KILL_MS).catch(() => undefined);

async function measure(
  { browser }: Chrome,
  url: string,
  screenshot: string,
): Promise<PageReport & { heapMb: number }> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: 'en-US',
    colorScheme: 'light',
  });
  const page = await context.newPage();
  const broken = new Promise<never>((_, reject) => {
    page.on('pageerror', reject);
  });
  broken.catch(() => undefined);
  await page.goto(url);
  await Promise.race([
    broken,
    page.evaluate(() => window.bench.settled()),
    page
      .waitForSelector('[data-bench-failure]', { timeout: 0 })
      .then(async (alert) => Promise.reject(new Error((await alert.textContent()) ?? ''))),
  ]);
  const held = await page.evaluate(() => window.bench.report());
  await page.screenshot({ path: screenshot, animations: 'disabled' });
  const session = await context.newCDPSession(page);
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize } = await session.send('Runtime.getHeapUsage');
  await context.close();
  return { ...held, heapMb: Math.round(usedSize / 1e5) / 10 };
}

/** A scenario that saved messages and drew no row would count no re-render either. */
function refuse({ saved, phases }: PageReport): string | undefined {
  if (!phases.open) return 'React reported no commit, so nothing was counted';
  if (saved === 0 || phases.open.parts.settled.mounts > 0) return undefined;
  return 'No saved message was counted as a row';
}

/** The scenarios, read from the page: what they hold needs its bundler to load. */
async function list({ browser }: Chrome, origin: string): Promise<Entry[]> {
  const page = await browser.newPage();
  await page.goto(`${origin}${formatView(base)}`);
  const entries = await page.evaluate(() => window.bench.entries);
  await page.close();
  return entries;
}

async function main(): Promise<number> {
  const deadline = Number(options.deadline);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  write();

  prepare();
  const configFile = join(import.meta.dirname, 'vite.config.mts');
  await build({ configFile, logLevel: 'error' });
  const { resolvedUrls } = await preview({ configFile, logLevel: 'error' });
  const origin = resolvedUrls?.local[0];
  if (!origin) throw new Error('The built page has no address');

  let chrome: Chrome | undefined = await within(launch(), deadline);
  const views = viewsOf(await within(list(chrome, origin), deadline));
  const names = Object.keys(views).filter((name) => name.startsWith(options.only ?? ''));
  if (names.length === 0) throw new Error(`No view starts with ${options.only}`);
  for (const name of names) {
    const query = formatView(views[name]) + (options.hang === name ? '&hang=on' : '');
    const screenshot = `${name}.png`;
    const begun = Date.now();
    let outcome: ViewReport;
    try {
      chrome ??= await within(launch(), deadline);
      const held = await within(
        measure(chrome, `${origin}${query}`, join(out, screenshot)),
        deadline,
      );
      const reason = refuse(held);
      outcome = {
        url: query,
        screenshot,
        ms: Date.now() - begun,
        ...(reason ? { status: 'failed', reason } : { status: 'ok', ...held }),
      };
    } catch (error) {
      const [reason] = (error instanceof Error ? error.message : String(error)).split('\n');
      const status = error instanceof Late ? 'timeout' : 'failed';
      outcome = { url: query, ms: Date.now() - begun, status, reason };
      if (chrome) await kill(chrome);
      chrome = undefined;
    }
    report.views[name] = outcome;
    write();
    console.log(
      `${outcome.status.padEnd(7)} ${name} ${outcome.ms} ms` +
        ('reason' in outcome ? `: ${outcome.reason}` : ''),
    );
  }
  if (chrome) await kill(chrome);
  report.status = 'complete';
  write();

  const whole = Object.values(report.views).every(({ status }) => status === 'ok');
  console.log(`${names.length} views in ${Math.round(report.ms / 1000)} s -> ${out}`);
  if (options.compare) {
    const before: RunReport = JSON.parse(readFileSync(resolve(options.against), 'utf8'));
    const moves = compareRuns(before, report);
    printMoves(moves, before, report);
    if (moves.some(({ strict }) => strict)) return 1;
  }
  if (options.save) {
    if (!whole || options.only) throw new Error('Only a full run that measured every view is kept');
    writeFileSync(BASELINE, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Stored as ${BASELINE}`);
  }
  return whole ? 0 : 1;
}

/* Whatever is stuck, including the build, the process ends here with what it has written. */
setTimeout(() => {
  write();
  console.error(`Stopped after ${options.limit} ms. The report holds the views that ended.`);
  process.exit(1);
}, Number(options.limit)).unref();

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
