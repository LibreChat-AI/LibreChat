import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { phrase } from './texts';

const headers = { Authorization: 'Bearer fixture-token', 'X-Tenant': 'fixture-tenant' };
const fixture = async (page: Page, action: 'reset' | 'finish' | 'branch') =>
  expect(
    (await page.request.post(`/deployment/embed/api/fixture/${action}`, { headers })).ok(),
  ).toBe(true);

async function send(page: Page, text: string) {
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await field.fill(text);
  await field.press('Enter');
}

/** Gives the analysis chat more messages than its column has room for. */
async function fill(page: Page) {
  const rows = Array.from({ length: 12 }, (_, index) => ({
    messageId: `row-${index}`,
    parentMessageId: index ? `row-${index - 1}` : '00000000-0000-0000-0000-000000000000',
    conversationId: 'embed-analysis',
    isCreatedByUser: index % 2 === 0,
    sender: index % 2 ? 'Sales analyst' : 'User',
    text: `Row ${index}. ${'The figures for the quarter by region. '.repeat(6)}`,
    createdAt: new Date(Date.UTC(2026, 10, 24, 12, index)).toISOString(),
  }));
  await page.route('**/api/messages/embed-analysis', (route) => route.fulfill({ json: rows }));
}

/** The requests that started a turn: where each went, and what it named. */
function starts(page: Page) {
  const sent: Record<string, unknown>[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /\/api\/agents\/chat\/[^/]+$/.test(path)) {
      const { endpoint, endpointType, agent_id, model, spec, conversationId } =
        request.postDataJSON();
      const named = { endpoint, endpointType, agent_id, model, spec, conversationId };
      sent.push({ path: decodeURIComponent(path.split('/').pop() ?? ''), ...named });
    }
  });
  return sent;
}

test.beforeEach(async ({ page }) => {
  await page.goto('/?theme=embed');
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await fixture(page, 'reset');
  await page.reload();
});

test('a new chat runs on the default and keeps its transcript when it gets an id', async ({
  page,
}) => {
  const sent = starts(page);
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/General help/);
  await send(page, 'pricing');
  await expect(page.getByText('Answer 1 from Workspace models standard')).toBeVisible();
  await expect(page.getByTestId('chat-id')).toHaveText('embed-new-1');
  await expect(page.getByTestId('status')).toHaveText('running ready');
  expect(sent).toEqual([
    {
      path: 'Workspace models',
      endpoint: 'Workspace models',
      endpointType: 'custom',
      agent_id: undefined,
      model: 'standard',
      spec: 'general',
      conversationId: undefined,
    },
  ]);
  const prompt = page.locator('.message-render').first();
  await prompt.evaluate((node) => node.setAttribute('data-kept', ''));
  await expect(page.locator('.message-render').last()).toContainText('General help');
  await fixture(page, 'finish');
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  await expect(prompt).toHaveAttribute('data-kept', '');
  await expect(page.getByTestId('title')).toHaveText('About pricing');
  await expect(page.getByRole('button', { name: 'About pricing' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(page.getByTestId('events')).toHaveText('conversation:created');

  /* The page remembers the chat, so a reload opens it and its next turn needs no pick. */
  await page.reload();
  await expect(page.getByText('Answer 1 from Workspace models standard')).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  await send(page, 'more');
  await expect(page.getByText('Answer 2 from Workspace models standard')).toBeVisible();
  expect(sent[1]).toMatchObject({ spec: 'general', conversationId: 'embed-new-1' });
  expect(sent[1].agent_id).toBeUndefined();
});

test('a message is on the page before the server answers, and in the box again when it refuses', async ({
  page,
}) => {
  const answers: (() => void)[] = [];
  await page.route('**/api/agents/chat/*', async (route) => {
    await new Promise<void>((resolve) => answers.push(resolve));
    await route.fulfill({ status: 400, json: {} });
  });
  const landing = page.getByRole('button', { name: 'Suggest pricing' });
  await expect(landing).toBeVisible();
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/General help/);
  await send(page, 'pricing');
  await expect(page.locator('.message-render')).toHaveCount(2);
  await expect(page.locator('.message-render').first()).toContainText('pricing');
  await expect(landing).toHaveCount(0);
  await expect.poll(() => answers.length).toBe(1);

  answers[0]();
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await expect(field).toHaveValue('pricing');
  await expect(page.locator('.message-render')).toHaveCount(0);
  await expect(landing).toBeVisible();
});

test('a saved chat runs on its own agent, whatever new chats use', async ({ page }) => {
  const sent = starts(page);
  await page.getByRole('button', { name: 'Open analysis' }).click();
  await expect(page.getByText('Stored answer about Quarterly analysis')).toBeVisible();
  await expect(page.getByTestId('title')).toHaveText('Quarterly analysis');
  await expect(page.getByTestId('opened')).toHaveText('yes');
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/Sales analyst/);
  await send(page, 'next');
  await expect(page.getByText('Answer 1 from Sales analyst')).toBeVisible();
  expect(sent[0]).toMatchObject({ path: 'agents', agent_id: 'agent_analyst' });
  await fixture(page, 'finish');
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/General help/);
  await expect(page.getByTestId('events')).toHaveText('conversation:opened conversation:cleared');
});

test('a chat whose agent is gone waits for another choice, which is remembered', async ({
  page,
}) => {
  const sent = starts(page);
  await page.getByRole('button', { name: 'Old notes' }).click();
  await expect(page.getByText('Stored answer about Old notes')).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('ready unavailable');
  await page.getByRole('textbox', { name: phrase('com_ui_message_input') }).fill('hello');
  const button = page.getByRole('button', { name: phrase('com_nav_send_message') });
  await expect(button).toBeDisabled();
  await page.getByTestId('chat-agent-picker').click();
  await expect(page.getByRole('menuitemradio')).toHaveText([/General help/, /Sales analyst/]);
  await page.getByRole('menuitemradio', { name: 'Sales analyst' }).click();
  await button.click();
  await expect(page.getByText('Answer 1 from Sales analyst')).toBeVisible();
  expect(sent[0]).toMatchObject({ agent_id: 'agent_analyst', conversationId: 'embed-retired' });
  await page.getByRole('button', { name: 'Start over' }).click();
  await page.reload();
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/Sales analyst/);
});

test('a remembered agent that is gone falls back to the default', async ({ page }) => {
  await page.evaluate(() =>
    localStorage.setItem(
      'workspace:target',
      JSON.stringify({ endpoint: 'agents', agentId: 'agent_retired' }),
    ),
  );
  await page.reload();
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/General help/);
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  await expect(page.getByTestId('events')).toHaveText('target:fallback');
});

test('the same chat and its running reply move between two panels', async ({ page }) => {
  await send(page, 'pricing');
  await expect(page.getByText('Answer 1 from Workspace models standard')).toBeVisible();
  await page.getByRole('button', { name: 'Expand' }).click();
  const full = page.getByRole('region', { name: 'Full chat' });
  await expect(full.getByText('Answer 1 from Workspace models standard')).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('running ready');
  await fixture(page, 'finish');
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  await expect(page.getByTestId('chat-id')).toHaveText('embed-new-1');
  await expect(page.getByTestId('events')).toHaveText('conversation:created');
});

test('the host sends one turn into a chat it opens, and hears of it while the reply runs', async ({
  page,
}) => {
  const sent = starts(page);
  await page.getByRole('button', { name: 'Ask in analysis' }).click();
  await expect(page.getByTestId('sent')).toHaveText('embed-analysis');
  await expect(page.getByTestId('status')).toHaveText('running ready');
  await expect(page.getByText('Stored answer about Quarterly analysis')).toBeVisible();
  await expect(page.getByText('Answer 1 from Sales analyst')).toBeVisible();
  await page.getByRole('button', { name: 'Ask in analysis' }).click();
  await expect(page.getByTestId('sent')).toHaveText('busy');
  await fixture(page, 'finish');
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  expect(sent).toHaveLength(1);
  await expect(page.getByTestId('turns')).toHaveText(
    'accepted embed-analysis, finished embed-analysis',
  );
});

test('the host hears how a reply ended after the reader left its chat', async ({ page }) => {
  await page.getByRole('button', { name: 'Ask in analysis' }).click();
  await expect(page.getByTestId('turns')).toHaveText('accepted embed-analysis');
  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.getByTestId('chat-id')).toHaveText('none');
  await fixture(page, 'finish');
  await expect(page.getByTestId('turns')).toHaveText(
    'accepted embed-analysis, finished embed-analysis after leaving',
    { timeout: 15000 },
  );
});

test('a suggestion fills the composer, and unsent text survives the frame and a reload', async ({
  page,
}) => {
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  const suggestion = page.getByRole('button', { name: 'Suggest pricing' });
  await suggestion.click();
  await expect(field).toHaveValue('pricing in May');
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect(page.getByRole('region', { name: 'Full chat' }).getByRole('textbox')).toHaveValue(
    'pricing in May',
  );
  await page.reload();
  await expect(field).toHaveValue('pricing in May');
  await field.press('Enter');
  await expect(page.getByText('Answer 1 from Workspace models standard')).toBeVisible();
  await expect(suggestion).toHaveCount(0);
  await fixture(page, 'finish');
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  await expect(field).toHaveValue('');
});

test('the composer takes the focus of a button that goes away', async ({ page }) => {
  await fill(page);
  await page.getByRole('button', { name: 'Open analysis' }).click();
  await expect(page.getByText('Row 11.')).toBeInViewport();
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  const column = page.locator('[data-chat-panel] .scrollbar-gutter-stable');
  await column.hover();
  await page.mouse.wheel(0, -600);
  const control = page.getByRole('button', { name: phrase('com_ui_scroll_to_bottom') });
  await expect(control).toBeEnabled();
  await control.focus();
  await page.keyboard.press('Enter');
  await expect(control).toHaveCount(0);
  await expect(field).toBeFocused();

  await send(page, 'pricing');
  const stop = page.getByTestId('composer-stop-button');
  await expect(page.getByTestId('status')).toHaveText('running ready');
  await stop.focus();
  await page.keyboard.press('Enter');
  await expect(stop).toHaveCount(0);
  await expect(field).toBeFocused();
});

test('after a click in the messages, the arrow and page keys scroll them', async ({ page }) => {
  await fill(page);
  await page.getByRole('button', { name: 'Open analysis' }).click();
  const row = page.getByText('Row 11.');
  await expect(row).toBeInViewport();
  /* A host that keeps the focus around the panel, as a dialog does. */
  await page.getByRole('complementary', { name: 'Docked chat' }).evaluate((host) => {
    host.tabIndex = -1;
  });
  const column = page.locator('[data-chat-panel] .scrollbar-gutter-stable');
  const top = () => column.evaluate((node) => node.scrollTop);
  /** What a key moves the messages by, once they are still again. */
  const press = async (key: string) => {
    const before = await top();
    await page.keyboard.press(key);
    await page.waitForTimeout(400);
    return (await top()) - before;
  };
  await row.click();
  expect(await press('PageUp')).toBeLessThan(-100);
  expect(await press('ArrowUp')).toBeLessThan(0);
  expect(await press('ArrowDown')).toBeGreaterThan(0);

  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await field.click();
  for (const key of ['ArrowUp', 'PageUp']) expect(await press(key)).toBe(0);

  const prompt = page.locator('#row-10');
  await prompt.hover();
  await prompt.getByRole('button', { name: phrase('com_ui_edit'), exact: true }).click();
  const editor = page
    .getByRole('region', { name: phrase('com_ui_edit_message') })
    .getByRole('textbox');
  await editor.fill('One\nTwo\nThree');
  /* The messages make room for the editor. */
  await page.waitForTimeout(400);
  for (const key of ['ArrowUp', 'ArrowDown']) expect(await press(key)).toBe(0);
  /* These move the caret through the text, and the browser brings it into view. */
  for (const key of ['PageUp', 'PageDown']) {
    await press(key);
    await expect(editor).toBeFocused();
    await expect(editor).toBeInViewport();
  }
  await page.keyboard.press('Escape');

  const reply = page.locator('#row-11');
  await reply.hover();
  await reply.getByRole('button', { name: phrase('com_ui_more_options') }).click();
  await expect(page.getByRole('menuitem', { name: phrase('com_ui_fork') })).toBeVisible();
  for (const key of ['ArrowDown', 'ArrowUp', 'PageUp', 'PageDown']) {
    expect(await press(key)).toBe(0);
  }
});

test('an edited prompt the server refuses stays open and in view', async ({ page }) => {
  await fill(page);
  await page.route(/\/api\/agents\/chat\/[^/]+$/, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 400, json: { message: 'refused' } })
      : route.fallback(),
  );
  await page.getByRole('button', { name: 'Open analysis' }).click();
  await expect(page.getByText('Row 11.')).toBeInViewport();
  const prompt = page.locator('#row-0');
  await prompt.hover();
  await prompt.getByRole('button', { name: phrase('com_ui_edit'), exact: true }).click();
  const editor = page.getByRole('region', { name: phrase('com_ui_edit_message') });
  const field = editor.getByRole('textbox');
  await field.fill('Only the last quarter');
  await field.press('Control+Enter');
  await expect(editor.getByRole('alert')).toBeVisible();
  /* Longer than the trip to the end that a send starts. */
  await page.waitForTimeout(1000);
  await expect(field).toBeInViewport();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Only the last quarter');
});

test('rows of the host work from the keyboard in the menu and the history', async ({ page }) => {
  const picker = page.getByTestId('chat-agent-picker');
  await picker.focus();
  await page.keyboard.press('Enter');
  const row = page.getByRole('menuitem', { name: 'Create an agent' });
  await expect(page.getByRole('menuitemradio', { name: 'Sales analyst' })).toBeVisible();
  /* The menu is on screen before it takes the focus, and a key pressed until then misses it. */
  await expect(page.getByRole('menuitemradio', { name: 'General help' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('events')).toHaveText('create');
  await page.getByRole('button', { name: 'See all chats' }).press('Enter');
  await expect(page.getByTestId('events')).toHaveText('create all');
});

test('the host filters the history it replaced', async ({ page }) => {
  await expect(page.getByRole('button', { name: 'Quarterly analysis' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Archived report' })).toHaveCount(0);
});

test("the toolbar takes a button of the host's, and forks the chat into a new one", async ({
  page,
}) => {
  await page.getByRole('button', { name: 'Open analysis' }).click();
  const reply = page.locator('.message-render').last();
  await expect(reply).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open in report' })).toHaveCount(1);
  await reply.hover();
  /* The toolbar's buttons are laid out differently on a wide and a narrow page. */
  const own = reply.getByRole('button', { name: 'Open in report' });
  const copy = reply.getByRole('button', { name: phrase('com_ui_copy_to_clipboard') });
  for (const width of [1280, 900]) {
    await page.setViewportSize({ width, height: 720 });
    const size = await copy.boundingBox();
    expect(size).not.toBeNull();
    await expect.poll(async () => (await own.boundingBox())?.height).toBe(size?.height);
    expect((await own.boundingBox())?.width).toBe(size?.width);
  }
  await copy.click();
  await reply.getByRole('button', { name: 'Open in report' }).click();
  await expect(page.getByTestId('done')).toHaveText(
    'copy embed-analysis-2, report embed-analysis embed-analysis-2',
  );

  await reply.getByRole('button', { name: phrase('com_ui_more_options') }).press('Enter');
  const row = page.getByRole('menuitem', { name: phrase('com_ui_fork') });
  const panel = page.getByRole('menu', { name: phrase('com_ui_fork') });
  /* The menu takes focus as it opens, and would take it back from a row pressed before that. */
  await expect(page.getByRole('menu')).toBeFocused();
  await row.press('ArrowRight');
  /* Not on the info button, whose box opens on focus and covers the options. */
  await expect(panel).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(panel).toHaveCount(0);
  await expect(row).toBeFocused();
  await row.press('Enter');
  await panel.getByRole('button', { name: phrase('com_ui_fork'), exact: true }).click();
  await expect(page.getByTestId('chat-id')).toHaveText('embed-analysis-fork');
  await expect(page.getByRole('status').getByText(phrase('com_ui_fork_success'))).toBeVisible();
  await expect(page.getByRole('button', { name: 'Quarterly analysis, forked' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(page.getByRole('textbox', { name: phrase('com_ui_message_input') })).toBeFocused();
  await expect(page.getByTestId('events')).toHaveText(/conversation:forked$/);
  /* The notice leaves by itself, and never covers the host's page. */
  await expect(page.getByText(phrase('com_ui_fork_success'))).toHaveCount(0);
});

test("an agent in the picker carries the host's line about it", async ({ page }) => {
  await page.getByTestId('chat-agent-picker').click();
  const row = page.getByRole('menuitemradio', { name: 'Sales analyst' });
  await expect(row).toContainText('Knows the sales figures');
  await row.click();
  await expect(page.getByTestId('chat-agent-picker')).toHaveText(/^Sales analyst$/);
});

/** Ways a page can lay out the element the panel is in, 420 pixels wide, and what it leaves. */
const layouts = [
  {
    name: 'a column that does not stretch',
    css: 'display: flex; flex-direction: column; align-items: flex-start',
    left: 420,
  },
  {
    name: 'a centered column',
    css: 'display: flex; flex-direction: column; align-items: center',
    left: 420,
  },
  { name: 'a row', css: 'display: flex; align-items: flex-start', left: 420 },
  { name: 'a row with a rail', css: 'display: flex', rail: 120, left: 300 },
  { name: 'a grid that does not stretch', css: 'display: grid; justify-items: start', left: 420 },
  { name: 'a block', css: 'display: block', left: 420 },
];
for (const { name, css, rail, left } of layouts) {
  test(`the panel fills the width it is left in ${name}`, async ({ page }) => {
    const frame = page.getByRole('complementary', { name: 'Docked chat' });
    const panel = frame.locator('[data-chat-panel]');
    const field = panel.getByRole('textbox', { name: phrase('com_ui_message_input') });
    await expect(field).toBeAttached();
    await frame.evaluate(
      (host, { css, rail }) => {
        host.style.cssText += css;
        if (!rail) return;
        const aside = document.createElement('div');
        aside.style.cssText = `flex: none; width: ${rail}px`;
        host.prepend(aside);
      },
      { css, rail },
    );
    await expect.poll(async () => (await panel.boundingBox())?.width).toBe(left);
    await expect(field).toBeInViewport();
    expect((await field.boundingBox())?.width).toBeGreaterThan(left / 2);
  });
}

test("a part keeps its width in a column of the host's own", async ({ page }) => {
  const panel = page.locator('[data-chat-panel]');
  await expect(panel).toBeVisible();
  await panel.evaluate((main) => {
    main.parentElement!.style.alignItems = 'flex-start';
  });
  await expect.poll(async () => (await panel.boundingBox())?.width).toBe(420);
});

test("the host's hint is shown whole in a narrow panel and leaves the field's name alone", async ({
  page,
}) => {
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await expect(field).toHaveAttribute('placeholder', 'Ask anything, use @ for context');

  /** The empty field beside the same field with one letter in it, which takes one line. */
  const shown = async (width: number) => {
    await page
      .getByRole('complementary', { name: 'Docked chat' })
      .evaluate((panel, size) => (panel.style.width = `${size}px`), width);
    await field.fill('a');
    const line = await field.evaluate((box) => box.clientHeight);
    await field.fill('');
    return field.evaluate(
      (box, height) => ({
        wraps: box.clientHeight > height,
        cut: box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth,
      }),
      line,
    );
  };
  expect(await shown(350)).toEqual({ wraps: false, cut: false });
  expect(await shown(250)).toEqual({ wraps: true, cut: false });
});

test("an @ in the message offers the host's own records and writes the one picked", async ({
  page,
}) => {
  const field = page.getByRole('textbox', { name: phrase('com_ui_message_input') });
  await field.click();
  await page.keyboard.type('compare  now');
  for (let step = 0; step < ' now'.length; step += 1) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('@ord');
  const list = page.getByRole('listbox');
  await expect(list.getByRole('option')).toHaveText(['orders', 'Weekly orders']);
  await expect(field).toBeFocused();
  await expect(list).toBeInViewport();

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await expect(field).toHaveValue('compare @report(r1) now');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).toHaveValue('compare @ord now');

  /* The browser selects what it brought back, so this types over it. */
  await page.keyboard.type('@ord');
  await page.getByRole('option', { name: 'orders', exact: true }).click();
  await expect(field).toHaveValue('compare @table(orders) now');
  await expect(field).toBeFocused();
  await page.keyboard.type(' vs @');
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(field).toHaveValue('compare @table(orders) vs @ now');
});

for (const hold of [true, false]) {
  test(`Enter during a search, then a ${hold ? 'slow' : 'quick'} click on Send, sends once and stops nothing`, async ({
    page,
  }) => {
    const sent = starts(page);
    const stops: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/agents/chat/abort')) stops.push(request.url());
    });
    await page.getByRole('textbox', { name: phrase('com_ui_message_input') }).click();
    await page.keyboard.type('why is @timestamp');
    await page.getByTestId('composer-send-button').hover();
    await page.keyboard.press('Enter');
    const stop = page.getByTestId('composer-stop-button');

    /* Pressing takes the focus, which sends: Stop is under the pointer when it is released. */
    await page.mouse.down();
    if (hold) await expect(stop).toBeVisible();
    await page.mouse.up();

    await expect(page.getByText('Answer 1 from Workspace models standard')).toBeVisible();
    /* Longer than the Enter would have waited. */
    await page.waitForTimeout(1200);
    await expect(page.getByTestId('status')).toHaveText('running ready');
    expect(sent).toHaveLength(1);
    expect(stops).toEqual([]);

    await stop.click();
    await expect.poll(() => stops.length).toBe(1);
  });
}

const five = 'q1 a1 q2 a2 q3 a3 q4 a4 q5 a5';

/** Opens a chat on the older of two first answers, the branch that holds all five turns. */
async function branch(page: Page) {
  await fixture(page, 'branch');
  await page.reload();
  await page
    .getByRole('button', { name: phrase('com_ui_fork_mode_branches'), exact: true })
    .click();
  const newest = page.locator('.message-render').filter({ hasText: 'Answer b1' });
  await newest.hover();
  await newest.getByRole('navigation').getByRole('button').first().click();
  await expect(page.getByText('Answer a5')).toBeVisible();
}

type Painted = { rows: string; top: number };

/** Presses Regenerate on the first answer, and reads what the browser painted from there on: the
 *  messages, each by its name, and where the first question stands in the panel. */
async function rerun(page: Page): Promise<() => Promise<Painted[]>> {
  const answer = page.locator('.message-render').filter({ hasText: 'Answer a1' });
  await answer.hover();
  const button = answer.getByRole('button', { name: phrase('com_ui_regenerate') });
  await button.scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    const painted: Painted[] = [];
    Object.assign(window, { painted });
    const look = () => {
      const rows = [...document.querySelectorAll<HTMLElement>('.message-render')];
      const names = rows.map(
        ({ innerText }) => /(?:Question|Answer) (\w+)/.exec(innerText)?.[1] ?? '…',
      );
      const panel = rows[0]?.closest('[data-chat-panel]')?.getBoundingClientRect().top ?? 0;
      const top = Math.round((rows[0]?.getBoundingClientRect().top ?? 0) - panel);
      const last = painted[painted.length - 1];
      const now = { rows: names.join(' '), top };
      if (last?.rows !== now.rows || last.top !== now.top) painted.push(now);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await button.click();
  return () => page.evaluate(() => (window as Window & { painted?: Painted[] }).painted ?? []);
}

test('a regenerated answer is painted on its own branch from the click to the end', async ({
  page,
}) => {
  await branch(page);
  await page.route('**/api/agents/chat/agents', async (route) => {
    await page.waitForTimeout(300);
    await route.continue();
  });
  const painted = await rerun(page);
  await expect(page.getByText('Answer 1 from Sales analyst')).toBeVisible();
  await fixture(page, 'finish');
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  const steps = await painted();
  expect(steps.map(({ rows }) => rows)).toEqual([five, 'q1 …', 'q1 1']);
  expect(steps[2].top).toBe(steps[1].top);
});

test('a regenerate the server refuses leaves the reader where they were', async ({ page }) => {
  await branch(page);
  await page.route('**/api/agents/chat/agents', (route) =>
    route.fulfill({ status: 400, json: {} }),
  );
  const painted = await rerun(page);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('Answer a5')).toBeVisible();
  const steps = await painted();
  expect(steps.map(({ rows }) => rows)).toEqual([five, 'q1 …', five]);
  expect(steps[2].top).toBe(steps[0].top);
});

test('Stop before the server has answered ends the reply there and shows what it kept', async ({
  page,
}) => {
  await branch(page);
  let arrived: (() => void) | undefined;
  const running = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  await page.route('**/api/agents/chat/agents', async (route) => {
    /* The server runs the turn, and its answer never gets here. */
    await route.fetch();
    arrived?.();
  });
  await rerun(page);
  await running;
  await page.getByRole('button', { name: phrase('com_nav_stop_generating') }).click();
  await expect(page.getByText('Answer 1 from Sales analyst')).toBeVisible();
  await expect(page.getByText('Answer a5')).toHaveCount(0);
  await expect(page.getByTestId('status')).toHaveText('ready ready');
  await expect(page.getByRole('alert')).toHaveCount(0);
});
