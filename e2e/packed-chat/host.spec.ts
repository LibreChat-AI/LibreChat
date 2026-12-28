import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { phrase } from './texts';

/** Picks the agent a turn runs as, from the panel's agent menu. */
async function pickAgent(page: Page, name: string) {
  await page.getByTestId('chat-agent-picker').click();
  await page.getByRole('menuitemradio', { name }).click();
}

test('packed renderer leaves the surrounding page unchanged', async ({ page }) => {
  const errors: string[] = [];
  const fonts: string[] = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error);
  });
  page.on('response', (response) => {
    if (response.request().resourceType() === 'font' && response.ok()) fonts.push(response.url());
  });
  await page.goto('/');
  const outside = page.getByTestId('outside-utility');
  const scope = page.locator('.librechat');
  const hostState = () =>
    outside.evaluate((node) => {
      const style = getComputedStyle(node);
      const html = document.documentElement;
      return {
        html: html.outerHTML.split('>')[0],
        body: document.body.getAttribute('style'),
        counter: getComputedStyle(document.body).counterReset,
        storage: localStorage.getItem('color-theme'),
        display: style.display,
        color: style.color,
        font: style.fontFamily,
        token: style.getPropertyValue('--surface-primary'),
      };
    });
  await expect(outside).toBeVisible({ timeout: 5000 });
  expect(errors).toEqual([]);
  const before = await hostState();
  expect(before).toMatchObject({
    color: 'rgb(123, 45, 67)',
    storage: 'host',
    token: '',
    font: 'Georgia, serif',
  });
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect(scope.locator('strong')).toHaveText('Plain assistant reply');
  await expect(page.locator('#store')).toHaveText('false');
  await page.getByRole('button', { name: 'Toggle host atom' }).click();
  await expect(page.locator('#store')).toHaveText('true');
  await expect(page.getByTestId('locale')).toHaveText(phrase('com_ui_copy_code'));
  await expect(page.getByTestId('inside-utility')).toBeHidden();
  await expect(scope).toHaveClass(/\blight\b/);
  await expect(scope).toHaveCSS('font-family', /Inter/);
  await expect.poll(() => fonts.some((url) => url.includes('Inter-'))).toBe(true);
  await expect(page.locator('#lazy')).toHaveText('0');
  expect(await hostState()).toEqual(before);
  const light = await scope.evaluate((node) => getComputedStyle(node).backgroundColor);
  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await expect(scope).toHaveClass(/\bdark\b/);
  await expect(scope).not.toHaveCSS('background-color', light);
  expect(await hostState()).toEqual(before);

  await page.getByRole('button', { name: 'Portal menu' }).click();
  await expect(scope.getByRole('menuitem', { name: 'Portal item' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Add code' }).click();
  await expect(scope.locator('.hljs-keyword')).toHaveText('const');
  await expect(page.locator('#lazy')).toHaveText('1');
  await page.getByRole('button', { name: 'Add math' }).click();
  await expect(scope.locator('.katex-html')).toBeVisible();
  await expect(page.locator('#lazy')).toHaveText('2');
  await expect.poll(() => fonts.some((url) => url.includes('KaTeX_'))).toBe(true);
  expect(await hostState()).toEqual(before);
  await page.getByRole('button', { name: 'Unmount chat' }).click();
  await expect(scope).toHaveCount(0);
  expect(await hostState()).toEqual(before);
  expect(errors).toEqual([]);
});

test('packed transport starts, streams, replays, and aborts with authentication', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await page.getByRole('button', { name: 'Run protocol' }).click();
  await expect(page.locator('#protocol')).toHaveText('started, streamed, resumed, aborted');
  await expect(page.getByText('Backend reply')).toBeVisible();
  await expect(page.getByTestId('tool-call')).toContainText('lookup_records');
});

test('uses a bundled deployment theme and its packaged font', async ({ page }) => {
  const fonts: string[] = [];
  page.on('response', (response) => {
    if (response.request().resourceType() === 'font' && response.ok()) fonts.push(response.url());
  });
  const config = page.waitForResponse(
    (response) => new URL(response.url()).pathname.endsWith('/api/config'),
    { timeout: 8000 },
  );
  await page.goto('/?theme=bundled');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const scope = page.locator('.librechat');
  const response = await config;
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ interface: { theme: 'clickhouse' } });
  await expect(scope).toHaveAttribute('data-theme', 'clickhouse');
  await expect(page.getByTestId('theme-font')).toHaveCSS('font-family', /Inconsolata/);
  await expect.poll(() => fonts.some((url) => /inconsolata/i.test(url))).toBe(true);
  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await expect(scope).toHaveCSS('background-color', 'rgb(31, 31, 28)');
  await expect(page.getByTestId('host')).toHaveCSS('color', 'rgb(123, 45, 67)');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'clickhouse');
});

test('retries startup config and applies the deployment theme without remounting', async ({
  page,
}) => {
  await page.goto('/?theme=bundled');
  const config = '**/deployment/api/config';
  const statuses: number[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/deployment/api/config') {
      statuses.push(response.status());
    }
  });
  await page.route(config, (route) => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect(page.locator('.librechat')).toHaveAttribute('data-theme', 'clickhouse');
  expect(statuses).toEqual([503, 200]);
});

for (const [theme, color] of [
  ['inline', 'rgb(24, 35, 46)'],
  ['override', 'rgb(47, 58, 69)'],
]) {
  test(`applies the ${theme} definition without host CSS`, async ({ page }) => {
    await page.goto(`/?theme=${theme}`);
    await page.getByRole('button', { name: 'Mount chat' }).click();
    await expect(page.locator('.librechat')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('.librechat')).toHaveCSS('background-color', color);
    await expect(page.getByTestId('host')).toHaveCSS('color', 'rgb(123, 45, 67)');
  });
}

test('recovers conversation history after a failed first request', async ({ page }) => {
  const path = '/deployment/api/convos';
  await page.route(
    (url) => url.pathname === path,
    (route) => route.fulfill({ status: 503 }),
    {
      times: 1,
    },
  );
  const failure = page.waitForResponse(
    (response) => new URL(response.url()).pathname === path && response.status() === 503,
  );
  await page.goto('/?theme=parity');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await failure;
  const history = page.getByRole('region', { name: phrase('com_ui_chats') });
  await expect(history.getByRole('button', { name: 'First conversation' })).toBeVisible();
});

test('retries the failed history cursor without reloading the first page', async ({ page }) => {
  const first = 'First conversation';
  const cursors: (string | null)[] = [];
  let fail = true;
  await page.route(
    (url) => url.pathname === '/deployment/api/convos',
    (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      cursors.push(cursor);
      return cursor && fail ? route.fulfill({ status: 503 }) : route.continue();
    },
  );
  await page.goto('/?theme=parity');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const history = page.getByRole('region', { name: phrase('com_ui_chats') });
  await history.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  const retry = history.getByRole('button', { name: phrase('com_ui_retry') });
  await expect(retry).toBeEnabled({ timeout: 15_000 });
  await expect(history.getByRole('alert')).toBeVisible();
  await expect(history.getByRole('button', { name: first })).toBeVisible();
  cursors.length = 0;
  fail = false;
  await retry.click();
  await expect(history.getByRole('button', { name: 'Fixture history' })).toBeVisible();
  expect(cursors).toEqual(['fixture+next']);
});

test('drops cached history and cancels pagination when the account changes', async ({ page }) => {
  const requests: { auth: string | undefined; cursor: string | null }[] = [];
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === '/deployment/api/convos',
    async (route) => {
      const auth = route.request().headers().authorization;
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      requests.push({ auth, cursor });
      if (cursor) await pending;
      const first = auth === 'Bearer fixture-first';
      await route
        .fulfill({
          json: {
            conversations: [
              {
                conversationId: first ? 'first' : 'second',
                title: first ? 'First account' : 'Second account',
              },
            ],
            nextCursor: first && !cursor ? 'first-cursor' : null,
          },
        })
        .catch((error) => {
          if (!cursor) throw error;
        });
    },
  );
  await page.goto('/?theme=session');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const first = page.getByRole('button', { name: 'First account' });
  await expect(first).toBeVisible();
  const next = page.waitForRequest(
    (request) => new URL(request.url()).searchParams.get('cursor') === 'first-cursor',
  );
  await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  const request = await next;
  const cancelled = page.waitForEvent('requestfailed', (failed) => failed === request);
  try {
    await page.getByRole('button', { name: 'Switch account' }).click();
    await expect(first).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Second account' })).toBeVisible();
    await cancelled;
  } finally {
    release();
  }
  await page.getByRole('button', { name: 'Switch account' }).click();
  await expect(first).toBeVisible();
  expect(requests).toEqual([
    { auth: 'Bearer fixture-first', cursor: null },
    { auth: 'Bearer fixture-first', cursor: 'first-cursor' },
    { auth: 'Bearer fixture-second', cursor: null },
    { auth: 'Bearer fixture-first', cursor: null },
  ]);
});

test('uses the scoped dark foreground for conversation history', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/?theme=parity');
  await page.addStyleTag({ content: 'body { color: black; }' });
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const scope = page.locator('.librechat');
  await expect(scope).toHaveClass(/\bdark\b/);
  await expect(scope).toHaveAttribute('data-theme', 'clickhouse');
  const color = await scope.evaluate((node) => {
    const probe = document.createElement('span');
    probe.style.color = 'rgb(var(--text-primary))';
    node.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(color).not.toBe('rgb(0, 0, 0)');
  await expect(page.getByRole('region', { name: phrase('com_ui_chats') })).toHaveCSS(
    'color',
    color,
  );
  await expect(page.getByRole('button', { name: 'First conversation' })).toHaveCSS('color', color);
});

test('sends from the packed composer and reloads tool and MCP cards from history', async ({
  page,
}) => {
  await page.goto('/?theme=parity');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect(page.locator('.librechat')).toHaveAttribute('data-theme', 'clickhouse');
  await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  await page.getByRole('button', { name: 'Fixture history' }).click();
  await expect(page.getByText('Stored reply')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fixture history' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  const send = page.getByTestId('composer-send-button');
  await field.fill('Send parity');
  await expect(send).toBeDisabled();
  await field.press('Enter');
  await expect(field).toHaveValue('Send parity');
  await page.getByLabel('Agent', { exact: true }).selectOption('fixture-second');
  await expect(send).toBeEnabled();
  for (const chord of ['Shift+Enter', 'Control+Enter', 'Meta+Enter']) {
    await field.fill('Send parity');
    await field.press('End');
    await field.press(chord);
    await expect(field).toHaveValue('Send parity\n');
  }
  await field.fill('Send parity');
  await expect(field).toHaveValue('Send parity');
  await page.route(
    '**/deployment/api/agents/chat/agents',
    (route) => route.fulfill({ status: 400 }),
    {
      times: 1,
    },
  );
  await field.press('Enter');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(field).toHaveValue('Send parity');
  await expect(field).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(send).toBeDisabled();
  await expect(page.getByText('Streaming fixture reply')).toBeVisible();
  await expect(page.getByTestId('tool-call')).toContainText('lookup_records');
  const finish = await page.request.post('/deployment/api/fixture/finish', {
    headers: {
      Authorization: 'Bearer fixture-token',
      'X-Tenant': 'fixture-tenant',
      'X-LibreChat-Generation-Protocol': '2',
    },
    data: {},
  });
  expect(finish.ok()).toBe(true);
  await expect(page.getByText('Reloaded final reply')).toBeVisible();
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
  await expect(page.getByTestId('custom-result')).toHaveText('Custom summary');
  await expect(page.getByRole('region', { name: 'MCP resource' })).toHaveText('Summary resource');
  await page.reload();
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  await page.getByRole('button', { name: 'Fixture history' }).click();
  await expect(page.getByText('Reloaded final reply')).toBeVisible();
  await expect(page.getByRole('region', { name: 'MCP resource' })).toBeVisible();
});

async function startTranscript(page: Page, earlyAbort = false) {
  const headers = {
    Authorization: 'Bearer fixture-token',
    'X-Tenant': 'fixture-tenant',
    'X-LibreChat-Generation-Protocol': '2',
  };
  const start = await page.request.post('/deployment/api/agents/chat/agents', {
    headers,
    data: {
      conversationId: 'fixture-parity',
      agent_id: 'fixture-second',
      text: 'Send parity',
      parentMessageId: 'prior',
      fixtureEarlyAbort: earlyAbort,
      fixtureContext: 'external',
    },
  });
  expect(start.ok()).toBe(true);
  return headers;
}

for (const mode of ['HTTP 409', 'SSE final']) {
  test(`follows a replacement reported by ${mode} and reloads a reconciliation-only final`, async ({
    page,
  }) => {
    const headers = await startTranscript(page);
    await page.route(
      '**/deployment/api/agents/chat/status/fixture-parity',
      (route) =>
        route.fulfill({ json: { active: true, streamId: 'fixture-parity', createdAt: 2000 } }),
      { times: 1 },
    );
    await page.route(
      (url) =>
        url.pathname.endsWith('/stream/fixture-parity') &&
        url.searchParams.get('generationCreatedAt') === '2000',
      (route) =>
        mode === 'HTTP 409'
          ? route.fulfill({ status: 409, json: { code: 'GENERATION_REPLACED' } })
          : route.fulfill({
              contentType: 'text/event-stream',
              body: `data: ${JSON.stringify({
                final: true,
                reconcile: true,
                reconcileReason: 'generation_replaced',
                generationCreatedAt: 2000,
                conversation: { conversationId: 'fixture-parity' },
              })}\n\n`,
            }),
    );
    await page.route(
      '**/deployment/api/messages/fixture-parity',
      (route) => route.fulfill({ status: 503 }),
      { times: 1 },
    );
    await page.goto('/?theme=transcript');
    await page.getByRole('button', { name: 'Mount chat' }).click();
    await expect(page.getByText('Stored reply')).toBeVisible();
    await expect(page.getByText('Streaming fixture reply')).toBeVisible();
    await expect(page.getByText('Send parity', { exact: true })).toHaveCount(1);
    const finish = await page.request.post('/deployment/api/fixture/finish?reconcile', {
      headers,
      data: {},
    });
    expect(finish.ok()).toBe(true);
    await expect(page.getByText('Reloaded final reply')).toBeVisible();
  });
}

test('reloads history when the generation finishes before attachment', async ({ page }) => {
  let finished = false;
  await page.route('**/deployment/api/agents/chat/status/fixture-parity', (route) => {
    finished = true;
    return route.fulfill({ json: { active: false } });
  });
  await page.route('**/deployment/api/messages/fixture-parity', (route) => {
    if (!finished) return route.continue();
    return route.fulfill({
      json: [
        {
          conversationId: 'fixture-parity',
          messageId: 'finished-reply',
          content: [{ type: 'text', text: 'Reply saved before attachment' }],
          isCreatedByUser: false,
        },
      ],
    });
  });
  await page.goto('/?theme=transcript');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect(page.getByText('Reply saved before attachment')).toBeVisible();
});

test('removes preliminary rows after an early abort', async ({ page }) => {
  const headers = await startTranscript(page, true);
  await page.goto('/?theme=transcript');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const prompt = page.getByText('Send parity', { exact: true });
  await expect(prompt).toBeVisible();
  const finish = await page.request.post('/deployment/api/fixture/finish', { headers, data: {} });
  expect(finish.ok()).toBe(true);
  await expect(prompt).toHaveCount(0);
  await expect(page.getByText('Stored reply')).toBeVisible();
});

test('clears an early-aborted first turn when no conversation was saved', async ({ page }) => {
  const headers = await startTranscript(page, true);
  let aborted = false;
  await page.route('**/deployment/api/messages/fixture-parity', (route) =>
    aborted ? route.fulfill({ status: 404 }) : route.fulfill({ json: [] }),
  );
  await page.goto('/?theme=transcript');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const prompt = page.getByText('Send parity', { exact: true });
  await expect(prompt).toBeVisible();
  aborted = true;
  const finish = await page.request.post('/deployment/api/fixture/finish', { headers, data: {} });
  expect(finish.ok()).toBe(true);
  await expect(prompt).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('reconciles older saved replies after a recovered stream finishes normally', async ({
  page,
}) => {
  const headers = await startTranscript(page);
  let finished = false;
  await page.route('**/deployment/api/messages/fixture-parity', async (route) => {
    if (!finished) return route.continue();
    const response = await route.fetch();
    const messages: object[] = await response.json();
    await route.fulfill({
      response,
      json: [
        ...messages,
        {
          conversationId: 'fixture-parity',
          messageId: 'previous-generation',
          content: [{ type: 'text', text: 'Previous generation saved reply' }],
          isCreatedByUser: false,
        },
      ],
    });
  });
  await page.goto('/?theme=transcript');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect(page.getByText('Streaming fixture reply')).toBeVisible();
  finished = true;
  const finish = await page.request.post('/deployment/api/fixture/finish', { headers, data: {} });
  expect(finish.ok()).toBe(true);
  await expect(page.getByText('Reloaded final reply')).toBeVisible();
  await expect(page.getByText('Previous generation saved reply')).toBeVisible();
});

test('clears an unsaved first turn when retry missed the abort final', async ({ page }) => {
  let inactive = false;
  await page.route('**/deployment/api/messages/fixture-parity', (route) =>
    inactive ? route.fulfill({ status: 404 }) : route.fulfill({ json: [] }),
  );
  await page.route('**/deployment/api/agents/chat/status/fixture-parity', (route) =>
    route.fulfill({ json: { active: !inactive, streamId: 'fixture-parity', createdAt: 3000 } }),
  );
  await page.route(
    (url) => url.pathname.endsWith('/stream/fixture-parity'),
    (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: `data: ${JSON.stringify({
          created: true,
          message: {
            messageId: 'unsaved-prompt',
            conversationId: 'fixture-parity',
            isCreatedByUser: true,
            text: 'Unsaved first turn',
            content: [{ type: 'text', text: 'Unsaved first turn' }],
          },
          turn: { responseMessageId: 'unsaved-reply' },
        })}\n\n`,
      }),
  );
  await page.goto('/?theme=transcript');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  const prompt = page.getByText('Unsaved first turn');
  await expect(prompt).toBeVisible();
  const retry = page.getByRole('button', { name: phrase('com_ui_retry') });
  await expect(retry).toBeVisible();
  inactive = true;
  await retry.click();
  await expect(prompt).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const scenario of ['successful reconciliation', 'a reconciliation retry']) {
  test(`clears the transcript error after ${scenario}`, async ({ page }) => {
    let failed = false;
    let unavailable = scenario === 'a reconciliation retry';
    let refused = 0;
    await page.route('**/deployment/api/messages/fixture-parity', (route) => {
      if (failed && unavailable) {
        refused++;
        return route.fulfill({ status: 503 });
      }
      return route.fulfill({
        json: failed
          ? [
              {
                conversationId: 'fixture-parity',
                messageId: 'failed-reply',
                content: [{ type: 'text', text: 'Saved failure response' }],
                isCreatedByUser: false,
              },
            ]
          : [],
      });
    });
    await page.route('**/deployment/api/agents/chat/status/fixture-parity', (route) =>
      route.fulfill({ json: { active: true, streamId: 'fixture-parity', createdAt: 3000 } }),
    );
    await page.route(
      (url) => url.pathname.endsWith('/stream/fixture-parity'),
      (route) => {
        failed = true;
        return route.fulfill({
          contentType: 'text/event-stream',
          body: 'event: error\ndata: {"error":"Fixture generation failed"}\n\n',
        });
      },
    );
    await page.goto('/?theme=transcript');
    await page.getByRole('button', { name: 'Mount chat' }).click();
    const retry = page.getByRole('button', { name: phrase('com_ui_retry') });
    const saved = page.getByText('Saved failure response');
    if (unavailable) {
      await expect.poll(() => refused).toBeGreaterThan(0);
      await expect(retry).toBeEnabled({ timeout: 15_000 });
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(saved).toHaveCount(0);
      unavailable = false;
      await retry.click();
    }
    await expect(saved).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(retry).toHaveCount(0);
  });
}

for (const terminal of ['a server error', 'a control-only final']) {
  test(`clears an unsaved first turn after ${terminal}`, async ({ page }) => {
    let failed = false;
    await page.route('**/deployment/api/messages/fixture-parity', (route) =>
      failed ? route.fulfill({ status: 404 }) : route.fulfill({ json: [] }),
    );
    await page.route('**/deployment/api/agents/chat/status/fixture-parity', (route) =>
      route.fulfill({ json: { active: true, streamId: 'fixture-parity', createdAt: 3000 } }),
    );
    await page.route(
      (url) => url.pathname.endsWith('/stream/fixture-parity'),
      (route) => {
        failed = true;
        const created = {
          created: true,
          message: {
            messageId: 'unsaved-failed-prompt',
            conversationId: 'fixture-parity',
            isCreatedByUser: true,
            text: 'Unsaved failed prompt',
            content: [{ type: 'text', text: 'Unsaved failed prompt' }],
          },
          turn: { responseMessageId: 'unsaved-failed-reply' },
        };
        const ending =
          terminal === 'a server error'
            ? 'event: error\ndata: {"error":"Fixture generation failed"}'
            : `data: ${JSON.stringify({
                final: true,
                reconcile: true,
                reconcileReason: 'terminal_payload_missing',
                terminalStatus: 'aborted',
                conversation: { conversationId: 'fixture-parity' },
              })}`;
        return route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify(created)}\n\n${ending}\n\n`,
        });
      },
    );
    const absent = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/deployment/api/messages/fixture-parity' &&
        response.status() === 404,
    );
    await page.goto('/?theme=transcript');
    await page.getByRole('button', { name: 'Mount chat' }).click();
    await absent;
    await expect(page.getByText('Unsaved failed prompt')).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole('button', { name: phrase('com_ui_retry') })).toHaveCount(0);
  });
}

test('rechecks status when a replacement leaves no saved conversation', async ({ page }) => {
  let replaced = false;
  let probes = 0;
  await page.route('**/deployment/api/messages/fixture-parity', (route) =>
    replaced ? route.fulfill({ status: 404 }) : route.fulfill({ json: [] }),
  );
  await page.route('**/deployment/api/agents/chat/status/fixture-parity', (route) => {
    probes++;
    return route.fulfill({
      json: { active: !replaced, streamId: 'fixture-parity', createdAt: 3000 },
    });
  });
  await page.route(
    (url) => url.pathname.endsWith('/stream/fixture-parity'),
    (route) => {
      replaced = true;
      return route.fulfill({
        contentType: 'text/event-stream',
        body: `data: ${JSON.stringify({
          final: true,
          reconcile: true,
          reconcileReason: 'generation_replaced',
          conversation: { conversationId: 'fixture-parity' },
        })}\n\n`,
      });
    },
  );
  await page.goto('/?theme=transcript');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect.poll(() => probes, { timeout: 15_000 }).toBe(2);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('hydrates a stored tool result through the packed root', async ({ page }) => {
  const tool = {
    id: 'stored-tool',
    name: 'lookup_records',
    args: '{}',
    output: 'Preview only',
    outputTruncated: true,
    runStepStatus: 'completed',
  };
  await page.route('**/deployment/api/messages/fixture-parity?toolPreviews=1', (route) =>
    route.fulfill({
      json: [
        {
          conversationId: 'fixture-parity',
          messageId: 'stored-message',
          isCreatedByUser: false,
          content: [
            { type: 'tool_call', tool_call: tool },
            {
              type: 'activity_label',
              activity_label: 'Checked stored records',
              activity_label_type: 'phase',
              activity_start_index: 0,
              activity_count: 1,
              pending: false,
            },
          ],
        },
      ],
    }),
  );
  let requests = 0;
  await page.route(
    '**/deployment/api/messages/fixture-parity/stored-message/parts/0?*',
    (route) => {
      requests++;
      expect(route.request().headers().authorization).toBe('Bearer fixture-token');
      expect(route.request().headers()['x-tenant']).toBe('fixture-tenant');
      expect(new URL(route.request().url()).searchParams.get('toolCallId')).toBe('stored-tool');
      return route.fulfill({
        json: {
          conversationId: 'fixture-parity',
          messageId: 'stored-message',
          partIndex: 0,
          tool_call: { ...tool, output: 'Complete stored tool result', outputTruncated: false },
        },
      });
    },
  );
  await page.goto('/?theme=parity');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  await page.getByRole('button', { name: 'Fixture history' }).click();
  const result = page.getByText('Complete stored tool result', { exact: true });
  const phase = page.getByRole('button', { name: 'Checked stored records' });
  await expect(phase).toHaveAttribute('aria-expanded', 'false');
  expect(requests).toBe(0);
  await phase.click();
  await expect(result).toBeVisible();
  await phase.click();
  await expect(result).toHaveCount(0);
  await phase.click();
  await expect(result).toBeVisible();
  expect(requests).toBe(1);
});

async function resetPanel(page: Page) {
  const response = await page.request.post('/deployment/api/fixture/reset', {
    headers: {
      Authorization: 'Bearer fixture-token',
      'X-Tenant': 'fixture-tenant',
      'X-LibreChat-Generation-Protocol': '2',
    },
    data: {},
  });
  expect(response.ok()).toBe(true);
}

test('runs the whole packed panel without host-owned chat orchestration', async ({ page }) => {
  await resetPanel(page);
  await page.route('**/deployment/api/files/download/fixture-owner/fixture-csv', (route) => {
    expect(route.request().headers().authorization).toBe('Bearer fixture-token');
    expect(route.request().headers()['x-tenant']).toBe('fixture-tenant');
    return route.fulfill({ contentType: 'text/csv', body: 'name\nfixture\n' });
  });
  await page.route('**/deployment/api/files/code/download/**', (route) => {
    expect(route.request().headers().authorization).toBe('Bearer fixture-token');
    expect(new URL(route.request().url()).searchParams.get('execution_profile')).toBe('stateful');
    return route.fulfill({ contentType: 'text/csv', body: 'name\nfixture\n' });
  });
  await page.route('**/deployment/images/chart.png', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>',
    }),
  );
  await page.goto('/?theme=panel');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await expect(page.locator('.librechat')).toHaveAttribute('data-theme', 'clickhouse');
  await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  await page.getByRole('button', { name: 'Fixture history' }).click();
  await expect(page.getByText('Stored reply')).toBeVisible();
  const thumbnail = page.getByRole('button', {
    name: phrase('com_ui_view_image_in_dialog', { 0: 'chart.png' }),
  });
  await expect(thumbnail).toHaveCount(1);
  await expect(thumbnail.locator('img')).toHaveAttribute(
    'src',
    /\/deployment\/images\/chart\.png$/,
  );
  await page.route('**/deployment/api/files/download/fixture-owner/fixture-document', (route) => {
    expect(route.request().headers().authorization).toBe('Bearer fixture-token');
    return route.fulfill({ contentType: 'text/plain', body: 'stored notes' });
  });
  const notes = page.waitForEvent('download');
  await page.getByRole('button', { name: /notes\.txt/ }).click();
  expect((await notes).suggestedFilename()).toBe('notes.txt');
  await pickAgent(page, 'Second agent');
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await field.fill('Send parity');
  await field.press('Enter');
  await expect(page.getByText('Streaming fixture reply')).toBeVisible();
  const tool = { 0: 'lookup_records' };
  await expect(
    page
      .getByText(phrase('com_ui_tool_preparing', tool))
      .or(page.getByText(phrase('com_ui_tool_calling', tool)))
      .or(page.getByText(phrase('com_ui_running_var', tool)))
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  const live = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download live CSV' }).click();
  expect((await live).suggestedFilename()).toBe('live.csv');
  const finish = await page.request.post('/deployment/api/fixture/finish', {
    headers: {
      Authorization: 'Bearer fixture-token',
      'X-Tenant': 'fixture-tenant',
      'X-LibreChat-Generation-Protocol': '2',
    },
    data: {},
  });
  expect(finish.ok()).toBe(true);
  await expect(page.getByText('Reloaded final reply')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Host card' })).toHaveText('Summary resource');
  /* The host's body for lookup_records opens inside the stock card; the other call keeps the
     package's parameters and output. */
  await page
    .getByRole('button', { name: /lookup_records/ })
    .first()
    .click();
  await expect(page.getByRole('region', { name: 'Host tool body' })).toHaveText(
    'Query {} · Results Records found',
  );
  await expect(page.getByRole('region', { name: 'Host tool body' })).toHaveCount(1);
  if (process.env.TOOL_INFO_SCREENSHOT) {
    /* The stock card's header and the host's body inside it. */
    await page.waitForTimeout(600); // the card's expand transition
    const head = await page
      .getByRole('button', { name: /lookup_records/ })
      .first()
      .boundingBox();
    const body = await page.getByRole('region', { name: 'Host tool body' }).boundingBox();
    const top = Math.min(head!.y, body!.y) - 12;
    const bottom = Math.max(head!.y + head!.height, body!.y + body!.height) + 12;
    await page.screenshot({
      path: process.env.TOOL_INFO_SCREENSHOT,
      clip: { x: 0, y: Math.max(0, top), width: page.viewportSize()!.width, height: bottom - top },
    });
  }
  await expect(field).toHaveValue('');
  await page.getByRole('button', { name: phrase('com_ui_show_n_files', { 0: 2 }) }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /result\.csv/ }).click();
  expect((await download).suggestedFilename()).toBe('result.csv');
  const fallback = page.waitForEvent('download');
  await page.getByRole('button', { name: /fallback\.csv/ }).click();
  expect((await fallback).suggestedFilename()).toBe('fallback.csv');
});

test('recovers a new panel conversation when its first stream cannot open', async ({ page }) => {
  const id = 'acknowledged-chat';
  const base = '**/deployment/api/agents/chat';
  await page.route(`${base}/agents`, (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ text: 'Start a new chat' });
    return route.fulfill({
      json: { conversationId: id, streamId: id, generationCreatedAt: 3000 },
    });
  });
  await page.route(`${base}/stream/${id}?*`, (route) => route.fulfill({ status: 502 }));
  await page.route(`${base}/status/${id}`, (route) => route.fulfill({ json: { active: false } }));
  await page.route(`**/deployment/api/messages/${id}`, (route) =>
    route.fulfill({
      json: [
        {
          conversationId: id,
          messageId: 'saved-first-reply',
          isCreatedByUser: false,
          content: [{ type: 'text', text: 'Saved first reply' }],
        },
      ],
    }),
  );
  await page.goto('/?theme=panel');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await pickAgent(page, 'Second agent');
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await field.fill('Start a new chat');
  await expect(page.getByTestId('composer-send-button')).toBeEnabled();
  await field.press('Enter');
  await page.getByRole('button', { name: phrase('com_ui_retry') }).click();
  await expect(page.getByText('Saved first reply')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const pause of ['ask', 'approval']) {
  test(`resumes the packed panel after ${pause}`, async ({ page }) => {
    await resetPanel(page);
    if (pause === 'approval') {
      await page.route(
        '**/deployment/api/agents/chat/resume',
        (route) => route.fulfill({ status: 503 }),
        {
          times: 1,
        },
      );
    }
    await page.goto(`/?theme=panel&pause=${pause}`);
    await page.getByRole('button', { name: 'Mount chat' }).click();
    await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
    await page.getByRole('button', { name: 'Fixture history' }).click();
    await pickAgent(page, 'Second agent');
    const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
    await field.fill('Send parity');
    const start = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/deployment/api/agents/chat/agents' &&
        response.request().method() === 'POST',
    );
    await expect(page.getByTestId('composer-send-button')).toBeEnabled();
    await field.press('Enter');
    expect((await start).ok()).toBe(true);
    if (pause === 'ask') {
      await page.getByRole('button', { name: /Staging/ }).click();
    } else {
      await page.getByRole('button', { name: phrase('com_ui_approve'), exact: true }).click();
      await pickAgent(page, 'Fixture agent');
      const submit = page.getByRole('button', { name: phrase('com_ui_submit'), exact: true });
      await submit.click();
      await expect(page.getByText(phrase('com_ui_approval_error'))).toBeVisible();
      /* The paused turn is still running: the composer offers Stop, not Send. */
      await expect(page.getByTestId('composer-stop-button')).toBeVisible();
      await expect(page.getByTestId('composer-send-button')).toHaveCount(0);
      await submit.click();
    }
    await expect(page.getByText('Reloaded final reply')).toBeVisible();
    await field.fill('Follow up');
    await expect(page.getByTestId('composer-send-button')).toBeEnabled();
  });
}

test('renders protected local images and code charts with headers only', async ({ page }) => {
  const backend = 'https://backend.example/deployment';
  const image = `/deployment/api/files/code/download/${'s'.repeat(21)}/${'f'.repeat(21)}`;
  const local = `/deployment/images/${'a'.repeat(24)}`;
  const chart = `${local}/local%20chart.png`;
  const attachment = `${local}/attachment.png`;
  await page.route(`${backend}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization,x-tenant,x-librechat-generation-protocol',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === image || path === chart || path === attachment) {
      const request = route.request().headers();
      if (
        request.authorization !== 'Bearer fixture-token' ||
        request['x-tenant'] !== 'fixture-tenant'
      ) {
        return route.fulfill({ status: 401, headers });
      }
      expect(request.cookie).toBeUndefined();
      return route.fulfill({
        headers,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>',
      });
    }
    if (path.endsWith('/convos')) {
      return route.fulfill({
        headers,
        json: {
          conversations: [{ conversationId: 'media-chat', title: 'Media chat' }],
          nextCursor: null,
        },
      });
    }
    if (path.endsWith('/messages/media-chat')) {
      return route.fulfill({
        headers,
        json: [
          {
            conversationId: 'media-chat',
            messageId: 'media-reply',
            isCreatedByUser: false,
            content: [
              { type: 'text', text: `![Code chart](${image})\n\n![Local chart](${chart})` },
            ],
            files: [
              {
                file_id: 'local-image',
                filename: 'attachment.png',
                type: 'image/png',
                filepath: attachment,
              },
            ],
          },
        ],
      });
    }
    return route.fulfill({
      headers,
      json: path.endsWith('/agents') ? { data: [], has_more: false } : { active: false },
    });
  });
  await page.goto('/?theme=panel&crossOrigin');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await page.getByRole('button', { name: 'Media chat' }).click();
  for (const name of ['Code chart', 'Local chart', 'attachment.png']) {
    const img = page.getByRole('img', { name, exact: true });
    await expect(img).toHaveAttribute('src', /^blob:/);
    await expect(img).toHaveJSProperty('naturalWidth', 20);
  }
});

test('opens and retries an authenticated file preview without a host renderer', async ({
  page,
}) => {
  await page.route(
    (url) => url.pathname === '/deployment/api/messages/fixture-parity',
    (route) => {
      expect(new URL(route.request().url()).searchParams.get('toolPreviews')).toBe('1');
      return route.fulfill({
        json: [
          {
            conversationId: 'fixture-parity',
            messageId: 'attachment-message',
            isCreatedByUser: true,
            files: [{ file_id: 'report/2026', filename: 'report.txt', type: 'text/plain' }],
          },
        ],
      });
    },
  );
  let reads = 0;
  await page.route('**/deployment/api/files/report%2F2026/preview', (route) => {
    const headers = route.request().headers();
    expect(headers.authorization).toBe('Bearer fixture-token');
    expect(headers['x-tenant']).toBe('fixture-tenant');
    if (++reads === 1) return route.fulfill({ status: 503 });
    return route.fulfill({
      json: { file_id: 'report/2026', status: 'ready', text: '<b>Extracted report</b>' },
    });
  });
  await page.goto('/?theme=parity');
  await page.getByRole('button', { name: 'Mount chat' }).click();
  await page.getByRole('button', { name: phrase('com_ui_load_more') }).click();
  await page.getByRole('button', { name: 'Fixture history' }).click();
  const file = page.getByRole('button', { name: /report\.txt/ });
  await expect(file).toBeVisible();
  expect(reads).toBe(0);
  const draft = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await draft.fill('Keep this draft');
  await page.getByRole('button', { name: 'Replace preview backend' }).click();
  await expect(draft).toHaveValue('Keep this draft');
  await file.click();
  const dialog = page.getByRole('dialog', { name: 'report.txt' });
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: phrase('com_ui_retry') }).click();
  await expect(dialog.getByText('<b>Extracted report</b>', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(file).toBeFocused();
  expect(reads).toBe(2);
});

test.describe('gallery', () => {
  test.use({ locale: 'en-US', viewport: { width: 1000, height: 960 } });

  /** Opens the stored conversation with its tool call expanded, as the screenshots show it. */
  async function open(page: Page, query: string) {
    await page.goto(`/?theme=gallery&${query}`);
    await page.getByRole('button', { name: 'Regional growth' }).click();
    await expect(page.getByRole('table')).toBeVisible();
    await page
      .getByRole('button', { name: /Ran run_select_query/ })
      .first()
      .click();
    /* The host's own body inside the stock card: its Query tab first, then its Results. */
    await expect(page.getByRole('tab', { name: 'Query' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText(/^SELECT region/)).toBeVisible();
    await page.getByRole('tab', { name: 'Results (4)' }).click();
    await expect(page.getByRole('tabpanel').getByRole('row')).toHaveCount(5);
  }

  /** What the page and the chat each paint, read from the browser. */
  function paint(page: Page) {
    return page.evaluate(() => {
      const host = getComputedStyle(document.querySelector('[data-testid="host-text"]')!);
      const panel = document.querySelector('[data-chat-panel]')!.parentElement!;
      const bubble = document.querySelector('.user-turn [data-testid="message-body"]')!;
      const prompt = bubble.querySelector('p')!;
      const tab = document.querySelector('[role="tab"][aria-selected="true"]')!;
      return {
        host: { font: host.fontFamily, color: host.color },
        canvas: getComputedStyle(panel).backgroundColor,
        bubble: getComputedStyle(bubble).backgroundColor,
        radius: getComputedStyle(bubble).borderTopLeftRadius,
        text: getComputedStyle(prompt).color,
        font: getComputedStyle(prompt).fontFamily,
        tab: getComputedStyle(tab).color,
        html: document.documentElement.getAttribute('style'),
      };
    });
  }

  const shots = process.env.GALLERY_SCREENSHOTS;
  for (const [name, query, scheme] of [
    ['default-light', 'mode=light', 'dark'],
    ['default-dark', 'mode=dark', 'light'],
    ['reference-fernleaf', 'mode=light&brand=fernleaf', 'dark'],
  ] as const) {
    test(`draws the stored conversation: ${name}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await open(page, query);
      const scope = page.locator('.librechat');
      const mode = query.includes('dark') ? 'dark' : 'light';
      await expect(scope).toHaveClass(new RegExp(`\\b${mode}\\b`));
      if (name.startsWith('reference'))
        await expect(scope).toHaveAttribute('data-theme', 'fernleaf');
      await expect(page.getByText('Which regions grew fastest last quarter?')).toBeVisible();
      await expect(page.getByText('East is the only region that shrank.')).toBeVisible();
      /* The stored reply stopped at the output limit, so its toolbar offers to continue it. */
      await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
      const painted = await paint(page);
      expect(painted.host).toEqual({ font: 'Georgia, serif', color: 'rgb(123, 45, 67)' });
      expect(painted.font).not.toContain('Georgia');
      expect(painted.text).not.toBe('rgb(123, 45, 67)');
      expect(painted.html).toBeNull();
      /* The panel fills the host's box: the composer sits inside it and the messages scroll. */
      const frame = await page.getByTestId('gallery-frame').boundingBox();
      const field = await page.getByRole('textbox', { name: 'Message input' }).boundingBox();
      expect(field!.y + field!.height).toBeLessThanOrEqual(frame!.y + frame!.height);
      /* Scrolled part-way, every row still on screen starts below the header's bottom edge:
         the header is an opaque band of its own, not an overlay. */
      const layout = await page.evaluate(() => {
        const header = document.querySelector('[data-chat-panel-header]')!;
        const rows = [...document.querySelectorAll('[data-chat-panel] .message-render')];
        let scroller = rows[0].parentElement!;
        while (getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement!;
        scroller.scrollTop = 40;
        const edge = header.getBoundingClientRect().bottom;
        const view = scroller.getBoundingClientRect();
        const visible = rows
          .map((row) => row.getBoundingClientRect())
          .filter((box) => box.bottom > view.top && box.top < view.bottom);
        return {
          background: getComputedStyle(header).backgroundColor,
          scrolled: scroller.scrollTop,
          gap: view.top - edge,
          under: visible.filter((box) => Math.max(box.top, view.top) < edge - 0.5).length,
        };
      });
      expect(layout.background).toBe(painted.canvas);
      expect(layout.scrolled).toBeGreaterThan(0);
      expect(layout.gap).toBeGreaterThanOrEqual(0);
      expect(layout.under).toBe(0);
      if (shots) {
        await page.mouse.move(0, 0);
        await page.getByTestId('gallery-frame').screenshot({ path: `${shots}/${name}.png` });
      }
    });
  }

  for (const mode of ['light', 'dark']) {
    test(`returns a narrow panel to its newest message: ${mode}`, async ({ page }) => {
      await open(page, `mode=${mode}`);
      const frame = page.getByTestId('gallery-frame');
      /* A side panel on a page that scrolls itself. */
      await frame.evaluate((node) => {
        Object.assign(node.style, { width: '400px', height: '520px', marginBottom: '3000px' });
      });
      const column = page.locator('[data-chat-panel] .scrollbar-gutter-stable');
      const left = () =>
        column.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
      const control = page.getByRole('button', { name: 'Scroll to bottom' });
      await column.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
      await expect(control).toHaveCount(0);

      await column.hover();
      await page.mouse.wheel(0, -400);
      await expect(control).toBeEnabled();
      expect(await left()).toBeGreaterThan(100);
      const box = (await control.boundingBox())!;
      const view = (await column.boundingBox())!;
      const band = (await page.locator('[data-composer-band]').boundingBox())!;
      expect(box.y).toBeGreaterThan(view.y);
      expect(box.y + box.height).toBeLessThan(band.y);
      expect(box.x).toBeGreaterThan(view.x);
      expect(box.x + box.width).toBeLessThanOrEqual(view.x + view.width);
      const background = await control.evaluate((node) => getComputedStyle(node).backgroundColor);
      expect(background).not.toBe('rgba(0, 0, 0, 0)');
      if (shots) await frame.screenshot({ path: `${shots}/scroll-${mode}.png` });

      const scrolled = await page.evaluate(() => window.scrollY);
      await control.click();
      await expect.poll(left).toBeLessThanOrEqual(1);
      await expect(control).toHaveCount(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
    });
  }

  test('the reference theme reaches the surfaces the stock theme draws', async ({ page }) => {
    await open(page, 'mode=light');
    const stock = await paint(page);
    await open(page, 'mode=light&brand=fernleaf');
    const fernleaf = await paint(page);
    expect(fernleaf.canvas).toBe('rgb(241, 247, 242)');
    expect(fernleaf.bubble).toBe('rgb(208, 233, 214)');
    expect(fernleaf.font).toContain('Trebuchet MS');
    /* The host's tab body reads the same theme variables, so it follows the theme too. */
    for (const key of ['canvas', 'bubble', 'radius', 'text', 'font', 'tab'] as const) {
      expect(fernleaf[key]).not.toBe(stock[key]);
    }
  });
});
