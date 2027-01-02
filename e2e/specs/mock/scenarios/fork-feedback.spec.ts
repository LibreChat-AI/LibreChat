import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { probeStyle } from './style.helpers';

/** The fork and feedback actions `@librechat/chat` now renders on a reply, with the fork request
 *  and the viewer's fork defaults supplied by the app's messages host. */

const uniqueLabel = (name: string) => `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const messagesView = (page: Page) => page.getByTestId('messages-view');
const messageRender = (page: Page, text: string) =>
  page.locator('.message-render').filter({ hasText: text }).last();

async function replyInNewChat(page: Page, label: string) {
  const reply = `E2E reply ${label}`;
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  const response = await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${label}`);
  expect(response.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(reply)).toBeVisible({ timeout: 30000 });
  await expect(page).toHaveURL(/\/c\/(?!new)[^/]+$/);
  /** Wait until the client stream settles so the row renders the finished More options menu. */
  await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
    timeout: 30000,
  });
  return reply;
}

test.describe('fork and feedback actions', () => {
  test.setTimeout(120000);

  test('forking the visible branch opens the copy @scenario:fork-visible-branch-opens-copy', async ({
    page,
  }) => {
    const reply = await replyInNewChat(page, uniqueLabel('actions-fork'));
    const sourceUrl = page.url();

    const row = messageRender(page, reply);
    await row.hover();
    await row.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Fork', exact: true }).click();
    const popover = page.getByRole('menu', { name: 'Fork', exact: true });
    await popover.getByRole('radio', { name: 'Visible', exact: true }).click();
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().includes('/api/convos/fork'),
        { timeout: 30000 },
      ),
      popover.getByRole('button', { name: 'Fork', exact: true }).click(),
    ]);
    expect(response.ok()).toBeTruthy();
    const { conversation } = (await response.json()) as {
      conversation: { conversationId: string };
    };

    await expect(page).toHaveURL(new RegExp(`/c/${conversation.conversationId}$`));
    expect(page.url()).not.toBe(sourceUrl);
    await expect(page.getByText('Successfully forked conversation', { exact: true })).toBeVisible();
    await expect(messagesView(page).getByText(reply)).toBeVisible();
  });

  test('the fork popover leads with the scope and shows every option at once @scenario:fork-popover-leads-with-scope-and-shows-all-options', async ({
    page,
  }) => {
    const reply = await replyInNewChat(page, uniqueLabel('fork-popover'));

    const row = messageRender(page, reply);
    await row.hover();
    await row.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Fork', exact: true }).click();
    const popover = page.getByRole('menu', { name: 'Fork', exact: true });
    await expect(popover.getByRole('radio', { name: 'Up to here' })).toBeChecked();

    /** Every choice is visible without a toggle. */
    await expect(popover.getByRole('button', { name: /^(More|Fewer) options$/ })).toHaveCount(0);
    await expect(popover.getByRole('switch', { name: 'Leave out files' })).toBeVisible();
    await expect(popover.getByRole('radio', { name: 'All', exact: true })).toBeChecked();

    await popover.getByRole('radio', { name: 'From here on' }).click();
    const [request] = await Promise.all([
      page.waitForRequest(
        (req) => req.method() === 'POST' && req.url().includes('/api/convos/fork'),
        { timeout: 30000 },
      ),
      popover.getByRole('button', { name: 'Fork', exact: true }).click(),
    ]);
    expect(request.postDataJSON()).toMatchObject({ splitAtTarget: true });
  });

  test('message hover buttons snap their hover tint instead of fading it @scenario:message-hover-buttons-snap-their-hover-tint', async ({
    page,
  }) => {
    const label = uniqueLabel('hover-tint');
    const first = await replyInNewChat(page, `${label}-first`);
    const secondReply = `E2E reply ${label}-second`;
    expect(
      (await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${label}-second`)).ok(),
    ).toBeTruthy();
    await expect(messagesView(page).getByText(secondReply)).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
      timeout: 30000,
    });

    /** The earlier reply's toolbar fades in and out; the latest one stays shown. Neither fades the
     *  tint a hovered button takes. */
    const earlier = messageRender(page, first);
    const latest = messageRender(page, secondReply);
    await earlier.hover();
    const buttons = [
      earlier.getByRole('button', { name: 'More options' }),
      latest.getByRole('button', { name: 'More options' }),
      latest.getByRole('button', { name: 'Copy to clipboard' }),
    ];
    /** A plain button fades its colors; the guard keeps the assertion from passing for nothing. */
    expect(await probeStyle(page, 'transition-colors', 'transition-property')).toMatch(/color/);
    for (const button of buttons) {
      await expect(button).toBeVisible();
      const property = await button.evaluate(
        (element) => getComputedStyle(element).transitionProperty,
      );
      expect(property).not.toMatch(/color|background/);
    }
  });

  test('Escape returns focus to the negative rating @scenario:feedback-dialog-focus', async ({
    page,
  }) => {
    const reply = await replyInNewChat(page, uniqueLabel('actions-negative-feedback'));
    const row = messageRender(page, reply);
    await row.hover();
    await row.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Needs improvement' }).click();
    await Promise.all([
      page.waitForResponse(
        (response) => response.request().method() === 'PUT' && response.url().includes('/feedback'),
      ),
      page.getByRole('menu', { name: 'Needs improvement' }).getByRole('menuitem').first().click(),
    ]);
    /** A rated reply keeps one row, announced as selected, whose panel adds a note. */
    const item = page.getByRole('menuitem', { name: 'Needs improvement Selected' });
    const panel = page.getByRole('menu', { name: 'Needs improvement' });
    const dialog = page.getByRole('dialog', { name: 'Feedback' });
    const openDetails = async () => {
      await item.press('Enter');
      /** The submenu puts focus on its first row once placed; a key pressed before that lands there instead of on Add details. */
      await expect(panel.getByRole('menuitem').first()).toBeFocused();
      await panel.getByRole('menuitem', { name: 'Add details' }).press('Enter');
    };
    await expect(item).toBeFocused();
    await openDetails();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(item).toBeFocused();
    await openDetails();
    await dialog.getByRole('button', { name: 'Remove rating' }).click();
    await expect(dialog).toBeHidden();
    const cleared = page.getByRole('menuitem', { name: 'Needs improvement', exact: true });
    await expect(cleared).toBeVisible();
    await expect(cleared).toBeFocused();
  });

  test('a positive rating survives menu reopen and reload @scenario:feedback-rating-persists', async ({
    page,
  }) => {
    const reply = await replyInNewChat(page, uniqueLabel('actions-feedback'));

    const row = messageRender(page, reply);
    await row.hover();
    await row.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Love this' }).click();
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === 'PUT' && res.url().includes('/feedback'),
        { timeout: 30000 },
      ),
      page.getByRole('menu', { name: 'Love this' }).getByRole('menuitem').first().click(),
    ]);
    expect(response.ok()).toBeTruthy();

    await expect(page.getByRole('menuitem', { name: 'Love this Selected' })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'Love this Selected' })).toBeHidden();
    await row.getByRole('button', { name: 'More options' }).click();
    await expect(page.getByRole('menuitem', { name: 'Love this Selected' })).toBeVisible();

    await page.reload();
    const reloaded = messageRender(page, reply);
    await reloaded.hover();
    await reloaded.getByRole('button', { name: 'More options' }).click();
    await expect(page.getByRole('menuitem', { name: 'Love this Selected' })).toBeVisible();
  });
});
