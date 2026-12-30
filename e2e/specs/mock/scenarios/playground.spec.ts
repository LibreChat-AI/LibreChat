import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openSettings } from './ui-scale.helpers';
import {
  NEW_CHAT_PATH,
  messagesView,
  replyPrompt,
  selectMockEndpoint,
  replyText,
  sendMessageAndWaitForCompletion,
} from '../helpers';

async function enterPlayground(page: Page) {
  // A small screen folds the chat options into the header's "More options" menu.
  const chat = page.getByRole('button', { name: 'Chat options' });
  if (await chat.count()) await chat.click();
  else await page.getByRole('button', { name: 'More options' }).first().click();
  await page.getByRole('menuitemcheckbox', { name: 'Playground mode' }).click();
}

async function open(page: Page) {
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, { label: 'Mock Provider A', model: 'mock-model-a' });
  expect(
    (await sendMessageAndWaitForCompletion(page, replyPrompt('playground'))).ok(),
  ).toBeTruthy();
}

test('playground preserves the editor and composer drafts after a write conflict @scenario:playground-ui-editor', async ({
  page,
}) => {
  await open(page);
  let busy = false;
  await page.route('**/api/messages/playground/*', (route) => {
    if (route.request().method() === 'POST') {
      busy = true;
      return route.fulfill({ status: 409, json: { code: 'conversation_busy' } });
    }
    return route.fulfill({
      json: {
        revision: null,
        covered: [],
        manual: [],
        shared: [],
        reason: busy ? 'conversation_busy' : undefined,
      },
    });
  });
  const composer = page.locator('#prompt-textarea');
  await composer.fill('Draft for the next send');
  await enterPlayground(page);
  await expect(composer).toBeDisabled();
  await expect(page.getByTestId('regenerate-generation-button')).toHaveCount(0);
  await expect(page.getByTestId('continue-generation-button')).toHaveCount(0);
  await messagesView(page).getByRole('button', { name: 'Add message' }).first().click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('radio', { name: 'Assistant' }).click();
  await editor.getByRole('textbox').fill('Manually added text');
  const save = editor.getByRole('button', { name: 'Save', exact: true });
  const conflict = page.waitForResponse(
    (response) => response.url().includes('/api/messages/playground/') && response.status() === 409,
  );
  await save.click();
  await conflict;
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(editor.getByRole('textbox')).toHaveAccessibleDescription(
    'Wait for the response to finish before changing conversation history.',
  );
  await expect(retry).toBeVisible();
  await expect(save).toBeDisabled();
  busy = false;
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(save).toBeEnabled();
  await expect(editor.getByRole('textbox')).toHaveValue('Manually added text');
  const address = page.url();
  await page.getByRole('link', { name: 'New chat', exact: true }).click();
  const navigation = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  await navigation.getByRole('button', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(address);
  await expect(editor.getByRole('textbox')).toHaveValue('Manually added text');
  await page.getByRole('button', { name: 'Exit playground' }).click();
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  await discard.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor.getByRole('textbox')).toHaveValue('Manually added text');
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Exit playground' }).click();
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue('Draft for the next send');
  await expect(messagesView(page).getByRole('button', { name: 'Add message' })).toHaveCount(0);
  await enterPlayground(page);
  await messagesView(page).getByRole('button', { name: 'Add message' }).first().click();
  await editor.getByRole('textbox').fill('Discard this edit');
  await page.getByRole('link', { name: 'New chat', exact: true }).click();
  await navigation.getByRole('button', { name: 'Discard and exit' }).click();
  await expect(page).toHaveURL(/\/c\/new$/);
});

test('playground keeps a draft when another tab deletes its anchor @scenario:playground-ui-anchor-removed', async ({
  page,
}) => {
  test.skip((page.viewportSize()?.width ?? 0) < 768, 'the mode switch is in the desktop header');
  await open(page);
  await enterPlayground(page);
  await messagesView(page).getByRole('button', { name: 'Add message' }).first().click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('textbox').fill('Keep this text');
  const other = await page.context().newPage();
  await other.goto(page.url());
  const action = messagesView(other).getByRole('button', { name: 'More options' }).first();
  await action.focus();
  await action.press('Enter');
  const menu = other.getByRole('menu', { name: 'More options' });
  /** The menu takes the focus once it is open. A key pressed on a row before that is lost. */
  await expect(menu).toBeFocused();
  await menu.getByRole('menuitem', { name: 'Delete message' }).press('Enter');
  const deleted = other.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' && response.url().includes('/api/messages/'),
  );
  await other
    .getByRole('dialog', { name: 'Delete message' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  expect((await deleted).status()).toBe(204);
  await other.close();
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor.getByRole('status')).toHaveText(
    'The message this was attached to was removed.',
  );
  await expect(editor.getByRole('textbox')).toHaveValue('Keep this text');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    messagesView(page).locator('.message-render').getByText('Keep this text', { exact: true }),
  ).toBeVisible();
});

for (const [action, endpoint] of [
  ['Archive', 'archive'],
  ['Duplicate', 'duplicate'],
  ['Delete', ''],
  ['Archive shortcut', 'archive'],
  ['Archive all chats', 'archive/all'],
  ['Delete all chats', 'all'],
] as const) {
  test(`playground guards ${action} before its request`, async ({ page }) => {
    await open(page);
    const address = page.url();
    await enterPlayground(page);
    await messagesView(page).getByRole('button', { name: 'Add message' }).first().click();
    const draft = page.getByRole('form', { name: 'Add message' }).getByRole('textbox');
    await draft.fill('Keep this draft');
    const bulk = action === 'Delete all chats' || action === 'Archive all chats';
    if (bulk) {
      // Exercise the real action without modifying the test account's other conversations.
      await page.route('**/api/convos/' + endpoint, (route) => route.fulfill({ json: {} }));
    }
    const requests: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === (action.startsWith('Delete') ? 'DELETE' : 'POST') &&
        new URL(request.url()).pathname === ['/api/convos', endpoint].filter(Boolean).join('/')
      ) {
        requests.push(request.url());
      }
    });
    const trigger = async () => {
      if (bulk) {
        await openSettings(page);
        const settings = page.getByRole('dialog', { name: 'Settings' });
        await settings.getByRole('tab', { name: 'Data controls' }).click();
        await settings.getByRole('button', { name: action }).click();
        const archive = action === 'Archive all chats';
        await page
          .getByRole('dialog', { name: archive ? 'Confirm archive' : 'Confirm clear' })
          .getByRole('button', { name: archive ? 'Archive' : 'Delete', exact: true })
          .click();
        return;
      }
      if (action === 'Archive shortcut') {
        await draft.blur();
        await page.keyboard.press('Control+Shift+L');
        return;
      }
      const menu = page.locator('#export-menu-button');
      if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click();
      await page.getByRole('menuitem', { name: action, exact: true }).click();
      if (action === 'Delete') {
        await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      }
    };
    await trigger();
    const dialog = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    if (bulk) await page.getByRole('button', { name: 'Close settings' }).click();
    expect(requests).toHaveLength(0);
    await expect(page).toHaveURL(address);
    await expect(draft).toHaveValue('Keep this draft');
    await trigger();
    await dialog.getByRole('button', { name: 'Discard and exit' }).click();
    await expect.poll(() => requests.length).toBe(1);
    await expect(page).not.toHaveURL(address);
  });
}

for (const width of [1280, 390]) {
  test(`late playground eligibility does not move conversation actions at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);

    const { promise, resolve } = Promise.withResolvers<void>();
    await page.route('**/api/messages/playground/*', async (route) => {
      await promise;
      await route.fulfill({ json: { revision: null, covered: [], manual: [], shared: [] } });
    });
    try {
      await page.locator('#export-menu-button:visible, #header-menu-button:visible').click();
      const exportItem = page.getByRole('menuitem', { name: 'Export', exact: true });
      const menu = page.getByRole('menu').filter({ has: exportItem });
      const playground = menu.getByRole('menuitemcheckbox', { name: 'Playground mode' });
      const actions = menu.locator('[role^="menuitem"]:not(#conversation-playground):visible');
      const positions = () =>
        actions.evaluateAll((items) =>
          items.map((item) => {
            const { x, y, width, height } = item.getBoundingClientRect();
            return { x, y, width, height };
          }),
        );
      await expect(menu).toHaveCSS('opacity', '1');
      await expect(exportItem).toBeVisible();
      await expect(playground).toHaveCount(0);
      const before = await positions();
      const target = (await exportItem.boundingBox())!;

      resolve();
      await expect(playground).toBeEnabled();
      expect(await positions()).toEqual(before);
      await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
      await expect(page.getByRole('dialog', { name: 'Export conversation' })).toBeVisible();
    } finally {
      resolve();
    }
  });
}

test('a failed playground check removes the loading row without moving focus', async ({ page }) => {
  await open(page);
  const { promise, resolve } = Promise.withResolvers<void>();
  await page.route('**/api/messages/playground/*', async (route) => {
    await promise;
    await route.fulfill({ status: 503, json: { message: 'Offline' } });
  });
  try {
    await page.locator('#export-menu-button').click();
    const loading = page.getByText('Playground mode', { exact: true });
    await expect(loading).toBeVisible();
    const archive = page.getByRole('menuitem', { name: 'Archive', exact: true });
    await archive.focus();
    await expect(archive).toBeFocused();
    resolve();
    await expect(loading).toHaveCount(0);
    await expect(archive).toBeFocused();
  } finally {
    resolve();
  }
});

test('protected history offers no playground toggle', async ({ page }) => {
  await open(page);
  await page.route('**/api/messages/playground/*', (route) =>
    route.fulfill({
      json: { revision: null, covered: [], manual: [], shared: [], reason: 'agent_history_locked' },
    }),
  );
  const eligibility = page.waitForResponse((response) =>
    response.url().includes('/api/messages/playground/'),
  );
  await page.locator('#export-menu-button').click();
  await eligibility;
  await expect(page.getByRole('menuitemcheckbox', { name: 'Playground mode' })).toHaveCount(0);
});

test('reduced-motion toggling leaves the visible message anchored @scenario:playground-ui-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  await page.route('**/api/messages/playground/*', (route) =>
    route.fulfill({
      json: { revision: null, covered: [], manual: [], shared: [] },
    }),
  );
  const row = messagesView(page).getByTestId('message-body').first();
  const top = () => row.evaluate((el) => el.getBoundingClientRect().top);
  const initial = await top();
  await enterPlayground(page);
  await expect(
    messagesView(page).getByRole('button', { name: 'Add message' }).first(),
  ).toBeVisible();
  expect(Math.abs((await top()) - initial)).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: 'Exit playground' }).click();
  expect(Math.abs((await top()) - initial)).toBeLessThanOrEqual(1);
});

test('adding an assistant turn submits the selected gap without a generation request @scenario:playground-ui-insertion', async ({
  page,
}) => {
  await open(page);
  const generations: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/(agents|ask)(\/|$)/.test(new URL(request.url()).pathname)
    )
      generations.push(request.url());
  });
  await enterPlayground(page);
  const gap = messagesView(page).getByRole('button', { name: 'Add message' }).first();
  const parent = (await gap.getAttribute('id'))?.replace('playground-add-', '');
  await gap.click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('radio', { name: 'Assistant' }).click();
  const addBox = editor.getByRole('textbox');
  const addPadding = await addBox.evaluate((el) => {
    const s = getComputedStyle(el);
    return { left: parseFloat(s.paddingLeft), top: parseFloat(s.paddingTop) };
  });
  expect(addPadding.left).toBeGreaterThanOrEqual(12);
  expect(addPadding.top).toBeGreaterThanOrEqual(8);
  await addBox.fill('Keep the route under five miles.');
  const request = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().includes('/api/messages/playground/'),
  );
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await request).postDataJSON()).toEqual({
    requestId: expect.any(String),
    revision: null,
    action: 'insert',
    parentMessageId: parent,
    role: 'assistant',
    selection: expect.objectContaining({ endpoint: 'Mock Provider A', model: 'mock-model-a' }),
    text: 'Keep the route under five miles.',
  });
  await expect(editor).toHaveCount(0);
  const rows = messagesView(page).locator('.message-render');
  for (const [row, text] of [
    [rows.filter({ hasText: 'Keep the route under five miles.' }).last(), 'Edited inserted turn'],
    [rows.first(), 'Edited original turn'],
  ] as const) {
    await row.hover();
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    const edit = messagesView(page).getByRole('region', { name: 'Edit message' });
    const editBox = edit.getByRole('textbox');
    const editPadding = await editBox.evaluate((el) => {
      const s = getComputedStyle(el);
      return { left: parseFloat(s.paddingLeft), top: parseFloat(s.paddingTop) };
    });
    expect(editPadding).toEqual(addPadding);
    await editBox.fill(text);
    await page.route(
      '**/api/messages/**',
      async (route) => {
        await expect(page.getByRole('button', { name: 'Exit playground' })).toBeDisabled();
        await route.continue();
      },
      { times: 1 },
    );
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(messagesView(page).getByText(text, { exact: true })).toBeVisible();
  }

  await page.getByRole('button', { name: 'Exit playground' }).click();
  await page.reload();
  await expect(messagesView(page).getByText('Edited inserted turn', { exact: true })).toBeVisible();
  await expect(messagesView(page).getByText('Edited original turn', { exact: true })).toBeVisible();
  expect(generations).toEqual([]);
});

async function twoTurns(page: Page) {
  await open(page);
  expect((await sendMessageAndWaitForCompletion(page, replyPrompt('second'))).ok()).toBeTruthy();
  await enterPlayground(page);
  await expect(messagesView(page).locator('[id^="playground-add-"]')).toHaveCount(4);
}

test('the add message card has even insets and ends before the navigation rail @scenario:playground-ui-insertion', async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 800 });
  await twoTurns(page);
  await messagesView(page).getByRole('button', { name: 'Add message' }).first().click();
  const editor = page.getByRole('form', { name: 'Add message' });
  const rail = page.getByRole('navigation', { name: 'Message navigation' });
  await expect(rail).toBeVisible();
  await expect(editor.getByRole('textbox')).toBeVisible();
  const card = (await editor.boundingBox())!;
  const field = (await editor.getByRole('textbox').boundingBox())!;
  const left = field.x - card.x;
  const right = card.x + card.width - field.x - field.width;
  expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
  expect(card.x + card.width).toBeLessThanOrEqual((await rail.boundingBox())!.x);
});

/** Where an element starts in the thread, however far the thread is scrolled. Shortly after a reply
 *  the thread still follows its end, and playground mode makes it longer. */
function topInThread(element: Element) {
  const thread = element.closest('.scrollbar-gutter-stable');
  if (!thread) throw new Error('The message is not in a thread');
  return (
    element.getBoundingClientRect().top - thread.getBoundingClientRect().top + thread.scrollTop
  );
}

/** The Delete action in a turn's hover row, the same one the overflow menu offers outside playground. */
async function deleteFromRow(page: Page, turn: number) {
  const row = messagesView(page).locator('.message-render').nth(turn);
  await row.hover();
  await row.getByRole('button', { name: 'Delete message' }).click();
}

test('playground lists Edit, Copy and Delete in the hover row and no overflow menu @scenario:playground-ui-remove', async ({
  page,
}) => {
  await twoTurns(page);
  await page.mouse.move(2, 2);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const rows = messagesView(page).locator('.message-render');
  const count = await rows.count();
  expect(count).toBe(4);
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    for (const name of ['Copy to clipboard', 'Edit', 'Delete message']) {
      const button = row.getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      await expect(button).toHaveCSS('opacity', '1');
    }
    await expect(row.getByRole('button', { name: 'More options' })).toHaveCount(0);
  }
  await expect(messagesView(page).getByRole('button', { name: 'Remove message' })).toHaveCount(0);

  // Normal chat keeps hover reveal on non-last turns on hover-capable viewports.
  if (await page.evaluate(() => matchMedia('(hover: hover)').matches)) {
    const firstBody = rows.first().getByTestId('message-body');
    const topInPlayground = await firstBody.evaluate(topInThread);
    await page.getByRole('button', { name: 'Exit playground' }).click();
    await page.mouse.move(2, 2);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const topInChat = await firstBody.evaluate(topInThread);
    expect(Math.abs(topInChat - topInPlayground)).toBeLessThanOrEqual(1);
    await expect(rows.first().getByRole('button', { name: 'Edit', exact: true })).toHaveCSS(
      'opacity',
      '0',
    );
  }
});

test('deleting an original turn from the hover row confirms, keeps later replies and reconnects the thread @scenario:playground-ui-remove', async ({
  page,
}) => {
  await twoTurns(page);
  const deletes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'DELETE' && request.url().includes('/api/messages/'))
      deletes.push(request.url());
  });
  await deleteFromRow(page, 0);
  const dialog = page.getByRole('dialog', { name: 'Delete message' });
  await expect(dialog).toBeVisible();
  expect(deletes).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(messagesView(page).getByText(replyPrompt('playground'))).toBeVisible();
  await deleteFromRow(page, 0);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(() => deletes.length).toBe(1);
  await expect(messagesView(page).getByText(replyPrompt('playground'))).toHaveCount(0);
  await expect(messagesView(page).getByText(replyText('playground'))).toBeVisible();
  await expect(messagesView(page).getByText(replyText('second'))).toBeVisible();
  await page.reload();
  await expect(messagesView(page).getByText(replyText('second'))).toBeVisible();
  await expect(messagesView(page).getByText(replyPrompt('playground'))).toHaveCount(0);
});

test('an added turn is deleted from the hover row like any other @scenario:playground-ui-remove', async ({
  page,
}) => {
  await open(page);
  await enterPlayground(page);
  await messagesView(page).locator('[id^="playground-add-"]').last().click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('textbox').fill('A scratch note');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    messagesView(page).locator('.message-render').getByText('A scratch note', { exact: true }),
  ).toBeVisible();
  const deleted = page.waitForRequest(
    (request) => request.method() === 'DELETE' && request.url().includes('/api/messages/'),
  );
  await deleteFromRow(page, 2);
  await page
    .getByRole('dialog', { name: 'Delete message' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await deleted;
  await expect(messagesView(page).getByText('A scratch note', { exact: true })).toHaveCount(0);
  await expect(messagesView(page).getByText(replyText('playground'))).toBeVisible();
});

test('the keyboard adds a turn from the gap and deletes it from the row @scenario:playground-ui-keyboard', async ({
  page,
}) => {
  await open(page);
  await enterPlayground(page);
  const add = messagesView(page).locator('[id^="playground-add-"]').last();
  await messagesView(page)
    .locator('.message-render')
    .last()
    .getByRole('button', { name: 'Delete message' })
    .focus();
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await expect(add.locator('xpath=..')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  const editor = page.getByRole('form', { name: 'Add message' });
  await expect(editor.getByRole('textbox')).toBeFocused();
  await page.keyboard.type('Typed with the keyboard');
  await page.keyboard.press('Control+Enter');
  await expect(editor).toHaveCount(0);
  await expect(
    messagesView(page).locator('.message-render').getByText('Typed with the keyboard'),
  ).toBeVisible();
  await expect(messagesView(page).locator('[id^="playground-add-"]').nth(2)).toBeFocused();
  const row = messagesView(page).locator('.message-render').nth(2);
  await row.getByRole('button', { name: 'Delete message' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Delete message' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(messagesView(page).getByText('Typed with the keyboard')).toHaveCount(0);
});

test('the add control hides again after Cancel once the pointer leaves @scenario:playground-ui-insertion', async ({
  page,
}) => {
  await open(page);
  test.skip(
    await page.evaluate(() => matchMedia('(hover: none)').matches),
    'A touch screen has no hover to leave',
  );
  await enterPlayground(page);
  const add = messagesView(page).locator('[id^="playground-add-"]').first();
  const wrapper = add.locator('xpath=..');
  await add.hover();
  await expect(wrapper).toHaveCSS('opacity', '1');
  await add.click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toHaveCount(0);
  await expect(add).toBeFocused();
  await page.mouse.move(2, 2);
  await expect(wrapper).toHaveCSS('opacity', '0');
});

test('the add control hides again after Save once the pointer leaves @scenario:playground-ui-insertion', async ({
  page,
}) => {
  await open(page);
  test.skip(
    await page.evaluate(() => matchMedia('(hover: none)').matches),
    'A touch screen has no hover to leave',
  );
  await enterPlayground(page);
  const add = messagesView(page).locator('[id^="playground-add-"]').first();
  await add.click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('textbox').fill('Pointer note');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    messagesView(page).locator('.message-render').getByText('Pointer note', { exact: true }),
  ).toBeVisible();
  await page.mouse.move(2, 2);
  for (const control of await messagesView(page).locator('[id^="playground-add-"]').all()) {
    await expect(control.locator('xpath=..')).toHaveCSS('opacity', '0');
  }
});

test('clicking Save while the add editor is revealing still submits @scenario:playground-ui-insertion', async ({
  page,
}) => {
  await open(page);
  await enterPlayground(page);
  await messagesView(page).locator('[id^="playground-add-"]').first().click();
  const editor = page.getByRole('form', { name: 'Add message' });
  await editor.getByRole('textbox').fill('Mid-reveal note');
  await editor.getByRole('button', { name: 'Save', exact: true }).click({ delay: 60 });
  await expect(editor).toHaveCount(0);
  await expect(
    messagesView(page).locator('.message-render').getByText('Mid-reveal note', { exact: true }),
  ).toBeVisible();
});

test('the keyboard gets the add control back after Escape and sees it @scenario:playground-ui-keyboard', async ({
  page,
}) => {
  await open(page);
  await enterPlayground(page);
  await page.mouse.move(2, 2);
  const row = messagesView(page).locator('.message-render').first();
  await row.getByRole('button', { name: 'Delete message' }).focus();
  await page.keyboard.press('Tab');
  const add = messagesView(page).locator('[id^="playground-add-"]').first();
  await expect(add).toBeFocused();
  await expect(add.locator('xpath=..')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  const editor = page.getByRole('form', { name: 'Add message' });
  await expect(editor.getByRole('textbox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(add.locator('xpath=..')).toHaveCSS('opacity', '1');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('the controls are reachable without hover and the editor fits the column @scenario:playground-ui-mobile', async ({
    page,
  }) => {
    await open(page);
    await enterPlayground(page);
    const rows = messagesView(page).locator('.message-render');
    for (let i = 0; i < (await rows.count()); i++) {
      for (const name of ['Copy to clipboard', 'Edit', 'Delete message']) {
        await expect(rows.nth(i).getByRole('button', { name, exact: true })).toHaveCSS(
          'opacity',
          '1',
        );
      }
    }
    const insert = messagesView(page).locator('[id^="playground-add-"]').first();
    await expect(insert).toBeVisible();
    await expect(insert.locator('xpath=..')).not.toHaveCSS('opacity', '0');
    await insert.tap();
    const editor = page.getByRole('form', { name: 'Add message' });
    await expect(editor).toBeVisible();
    const size = await editor
      .getByRole('textbox')
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(size).toBeGreaterThanOrEqual(16);
    const box = await editor.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  });
});
