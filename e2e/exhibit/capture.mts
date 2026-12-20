import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import type { BrowserServer, Browser, Page } from '@playwright/test';
import { startExhibitServer } from './server.mts';
import { opened, states } from './panel/states.mts';
import { fixtures } from './versions.mts';

const CASE_MS = 15_000;
const RUN_MS = 300_000;
const CLOSE_MS = 3_000;
/** Starts the names of captures of the panel, as opposed to the artifact alone. */
const PANEL = 'panel-';

interface Shot {
  name: string;
  status: 'ok' | 'failed' | 'timeout' | 'skipped';
  state?: string;
  ms: number;
}

/** `true` when the work ended in time. It is not stopped otherwise; killing the browser does that. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

const directory = process.argv[2] ?? 'e2e/exhibit/.captures';
/** Name of a case that never finishes, to check that a hang cannot stop the run. */
const stuck = process.env.EXHIBIT_CAPTURE_HANG;
const started = performance.now();
const left = (): number => RUN_MS - (performance.now() - started);

/** Whatever else goes wrong, the process ends. */
setTimeout(() => process.exit(2), RUN_MS + 15_000).unref();

await mkdir(directory, { recursive: true });
const server = await startExhibitServer({
  port: Number(process.env.EXHIBIT_PORT ?? 4281),
  panel: true,
});
let processes: { server: BrowserServer; browser: Browser } | undefined;

/** Ends the browser process itself. A browser that hangs would not answer a request to close. */
async function kill(): Promise<void> {
  const running = processes;
  processes = undefined;
  await within(running?.server.kill() ?? Promise.resolve(), CLOSE_MS).catch(() => undefined);
}

/** What LibreChat's panel shows in the end: the artifact, or the reason why there is none. */
async function capturePanel(page: Page, state: string, theme: string): Promise<string> {
  await page.setViewportSize({ width: 1200, height: 720 });
  /** Not until everything has loaded: one artifact takes long on purpose. */
  await page.goto(`${server.url}/panel/?state=${state}&theme=${theme}`, {
    waitUntil: 'domcontentloaded',
  });
  const panel = page.locator('section');
  const waiting = panel.getByText('Loading artifact');
  await panel.waitFor();
  if (state !== 'loading') {
    await waiting.waitFor({ state: 'detached', timeout: CASE_MS });
  }
  await page.waitForTimeout(400);
  if ((await waiting.count()) > 0) {
    return 'loading';
  }
  return (await panel.getByRole('alert').count()) > 0 ? 'message' : 'shown';
}

async function capture(id: string, theme: string, file: string, shot: Shot): Promise<void> {
  if (!processes) {
    const launched = await chromium.launchServer();
    processes = { server: launched, browser: await chromium.connect(launched.wsEndpoint()) };
  }
  const page = await processes.browser.newPage({ viewport: { width: 900, height: 700 } });
  if (id === stuck) {
    await new Promise(() => undefined);
  }
  if (id.startsWith(PANEL)) {
    shot.state = await capturePanel(page, id.slice(PANEL.length), theme);
    await page.screenshot({ path: file });
    await page.close();
    return;
  }
  await page.goto(`${server.url}/?case=${id}&theme=${theme}`, { waitUntil: 'domcontentloaded' });
  const section = page.locator('section:not([data-state=loading])');
  await section.waitFor();
  /** The frame has answered; its own scripts and files get a moment to finish. */
  await page.waitForTimeout(400);
  shot.state = (await section.getAttribute('data-state')) ?? undefined;
  await page.screenshot({ path: file });
  await page.close();
}

const shots: Shot[] = [];
const ids = [
  ...Object.keys(fixtures),
  ...Object.keys({ ...states, ...opened }).map((name) => PANEL + name),
];
for (const id of ids) {
  for (const theme of ['light', 'dark']) {
    const shot: Shot = { name: `${id}-${theme}`, status: 'skipped', ms: 0 };
    shots.push(shot);
    if (left() <= 0) {
      continue;
    }
    const from = performance.now();
    const work = capture(id, theme, join(directory, `${shot.name}.png`), shot);
    try {
      shot.status = (await within(work, Math.min(CASE_MS, left()))) ? 'ok' : 'timeout';
    } catch (error) {
      shot.status = 'failed';
      console.error(shot.name, error);
    }
    shot.ms = Math.round(performance.now() - from);
    if (shot.status !== 'ok') {
      work.catch(() => undefined);
      await kill();
    }
  }
}

await writeFile(join(directory, 'run.json'), JSON.stringify(shots, null, 2));
console.table(shots);
await kill();
await within(server.close(), CLOSE_MS);
process.exit(shots.every(({ status }) => status === 'ok') ? 0 : 1);
