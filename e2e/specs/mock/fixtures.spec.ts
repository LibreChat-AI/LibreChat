import fs from 'node:fs';
import tls from 'node:tls';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';
import { closeContext, expect, test, unroute } from './fixtures';
import { EDITOR_HOST, editorFile } from '../../setup/monaco';
import { unguardedRoutes } from '../../setup/routes';
import { GIT_HOST_URL } from './git.helpers';

const CONFIG_PATH = '/api/config';

/** Asks for the config from the page without waiting for the answer, as the app's own refetch does. */
async function requestConfig(page: Page) {
  await page.evaluate((path) => {
    void fetch(path);
  }, CONFIG_PATH);
}

/**
 * A handler that has fetched its response and reads the body only once `closed` settles, which is
 * the order a handler racing the end of a test runs in. `failure` settles with what it threw.
 */
/** Reads the config from the page, as the app would. */
async function readConfig(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async (path) => (await fetch(path)).json(), CONFIG_PATH);
}

function readAfterClose(closed: Promise<void>) {
  const fetched = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<unknown>();
  const handler = async (route: Route) => {
    const response = await route.fetch();
    fetched.resolve();
    await closed;
    try {
      await response.json();
    } catch (error) {
      failure.resolve(error);
      throw error;
    }
  };
  return { handler, fetched: fetched.promise, failure: failure.promise };
}

test.describe('route teardown', () => {
  test('a handler reading its fetched response after the test context closed does not fail the test', async ({
    page,
    context,
  }) => {
    await page.goto(CONFIG_PATH);
    const closed = Promise.withResolvers<void>();
    context.on('close', () => closed.resolve());
    const { handler, fetched } = readAfterClose(closed.promise);
    await page.route(`**${CONFIG_PATH}`, handler);
    await requestConfig(page);
    await fetched;
  });

  test('a handler reading its fetched response after a spec-opened context closed does not fail the test', async ({
    browser,
    baseURL,
  }) => {
    const profile = await browser.newContext({ baseURL });
    const page = await profile.newPage();
    await page.goto(CONFIG_PATH);
    const closed = Promise.withResolvers<void>();
    const { handler, fetched, failure } = readAfterClose(closed.promise);
    await page.route(`**${CONFIG_PATH}`, handler);
    await requestConfig(page);
    await fetched;

    await closeContext(profile);
    closed.resolve();
    /** The handler did throw; only the report against this test is gone. */
    expect(String(await failure)).toContain('Response has been disposed');
  });

  test('a handler that never returns does not hold the teardown', async ({ page }) => {
    await page.goto(CONFIG_PATH);
    const entered = Promise.withResolvers<void>();
    await page.route(`**${CONFIG_PATH}`, () => {
      entered.resolve();
      return new Promise<void>(() => undefined);
    });
    await requestConfig(page);
    await entered.promise;
  });
});

test.describe('route removal', () => {
  test('a handler still running when its route is removed answers its request', async ({
    page,
  }) => {
    await page.goto(CONFIG_PATH);
    const pattern = `**${CONFIG_PATH}`;
    const fetched = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    await page.route(pattern, async (route) => {
      const response = await route.fetch();
      fetched.resolve();
      await removed.promise;
      await route.fulfill({ response, json: { answeredBy: 'handler' } });
    });
    const inFlight = readConfig(page);
    await fetched.promise;

    await unroute(page, pattern);
    removed.resolve();

    expect(await inFlight).toEqual({ answeredBy: 'handler' });
    expect(await readConfig(page)).not.toHaveProperty('answeredBy');
  });
});

test.describe('code editor files', () => {
  test('only the version the loader asks for is served', () => {
    const loader = fs.readFileSync(
      require.resolve('@monaco-editor/loader/lib/cjs/config/index.js'),
      'utf8',
    );
    const [address] = /https:[^']+/.exec(loader) ?? [];
    expect(address).toContain(`${EDITOR_HOST}/npm/monaco-editor@`);

    expect(editorFile(`${address}/loader.js`)).toHaveProperty('path');
    expect(editorFile(`${address}/missing.js`)).toHaveProperty(
      'error',
      expect.stringContaining('does not have'),
    );
    expect(editorFile(`${EDITOR_HOST}/npm/monaco-editor@0.0.1/min/vs/loader.js`)).toHaveProperty(
      'error',
      expect.stringContaining('loads monaco-editor 0.0.1'),
    );
    expect(editorFile(`${EDITOR_HOST}/npm/other@1.0.0/index.js`)).toHaveProperty(
      'error',
      expect.stringContaining('only the internet can answer'),
    );
  });

  test('a request the fixture has no file for fails the test at once', async ({ page }) => {
    test.fail();
    await page.goto(`${EDITOR_HOST}/other.js`).catch(() => undefined);
    /** Only the handler's error can end this: running into the timeout is no expected failure. */
    await new Promise<never>(() => undefined);
  });
});

test.describe('specs that need the fixtures', () => {
  test('every one of them uses the fixtures', () => {
    const { file, project } = test.info();
    /** This file spells the broken forms out in the test below. */
    const unguarded = unguardedRoutes(project.testDir).filter(
      (line) => !line.startsWith(path.basename(file)),
    );
    expect(unguarded).toEqual([]);
  });

  test('a spec that does without them is named, also when only its helper needs them', () => {
    const dir = test.info().outputPath('specs');
    const own = "import { expect, test } from '@playwright/test';\n";
    const shared = "import { expect, test } from './fixtures';\n";
    const handler = 'export const answer = (route) => route.fetch();\n';
    const files = {
      'fixtures.ts': '/** `route.fetch()` */\n',
      'mocks.ts': handler,
      'direct.spec.ts': own + handler,
      'indirect.spec.ts': `${own}import { answer } from './mocks';\n`,
      'unrouted.spec.ts': `${shared}${handler}await page.unroute('**');\n`,
      'closed.spec.ts': `${shared}${handler}const other = await browser.newContext();\nawait other.close();\n`,
      'editor.spec.ts': `${own}await panel.getByRole('radio', { name: 'Code' }).click();\n`,
      'guarded.spec.ts': shared + handler,
      'plain.spec.ts': `${own}await page.unroute('**');\n`,
    };
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, source] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), source);
    }

    expect(unguardedRoutes(dir).map((line) => line.split(' ')[0])).toEqual([
      'closed.spec.ts',
      'direct.spec.ts',
      'editor.spec.ts',
      'indirect.spec.ts',
      'unrouted.spec.ts',
    ]);
  });
});

/** The servers every mock profile starts, each at the route its readiness check probes. */
const port = (name: string, fallback: string) => process.env[name] || fallback;
const HARNESS_SERVERS = [
  CONFIG_PATH,
  `http://127.0.0.1:${port('E2E_LABEL_PORT', '8889')}/`,
  `http://127.0.0.1:${port('E2E_FLUX_PORT', '8794')}/`,
  `http://127.0.0.1:${port('E2E_CODE_API_PORT', '8790')}/health`,
  `http://127.0.0.1:${port('E2E_RAG_API_PORT', '8791')}/health`,
  `http://127.0.0.1:${port('E2E_MCP_HTTP_PORT', '8765')}/`,
  `http://127.0.0.1:${port('E2E_MCP_OAUTH_PORT', '8767')}/`,
  `${GIT_HOST_URL}/`,
];

test.describe('harness connections', () => {
  /**
   * Playwright's Node-side requests reuse idle sockets for as long as the worker lives, so a
   * server that announces an idle deadline (`Keep-Alive: timeout=N`) and closes on it resets
   * whichever request next reuses the socket at that moment (see `e2e/setup/keepalive.js`).
   */
  test('every harness server keeps idle connections open for the client to close', async ({
    request,
  }) => {
    for (const url of HARNESS_SERVERS) {
      const response = await request.get(url, { ignoreHTTPSErrors: true });
      const headers = response.headers();
      expect(headers.connection, url).toBe('keep-alive');
      expect(headers['keep-alive'], url).toBeUndefined();
    }
  });

  /** A loaded machine can hold the worker up between its first TLS message and the request taking
   *  the socket, long enough for the server's reply to arrive (see `GIT_HOST_URL`). */
  test('the fake git host answers a worker that stalls while it connects', async ({ request }) => {
    const { connect } = tls;
    let stalls = 0;
    const stalling = new Proxy(connect, {
      apply(target, self, args) {
        const socket: tls.TLSSocket = Reflect.apply(target, self, args);
        return socket.once('connect', () => {
          stalls += 1;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        });
      },
    });
    Reflect.set(tls, 'connect', stalling);
    try {
      /** An earlier request may have left one idle connection to reuse; the others open their own. */
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => request.get(`${GIT_HOST_URL}/`)),
      );
      expect(responses.map((response) => response.status())).toEqual([200, 200, 200, 200]);
    } finally {
      Reflect.set(tls, 'connect', connect);
    }
    expect(stalls).toBeGreaterThan(0);
  });
});
