import type { Page, Locator } from '@playwright/test';
import {
  replyText,
  replyPrompt,
  messagesView,
  NEW_CHAT_PATH,
  isAgentsStream,
  MOCK_ENDPOINTS,
  conversationRow,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { expect, test } from '../fixtures';
import { clickRowMenu, openChatHistory } from './sidebar';

/**
 * Stop hides its button at the click, while the server can take a while longer to end the reply.
 * A message sent in between is meant for the chat after the stop, so it goes out by itself once
 * the reply is over; one queued before the stop stays for the reader to send.
 */
test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });

/** Enter queues during a reply, so a message sent before the stop does not join that reply. */
test.beforeEach(({ page }) =>
  page.addInitScript(() => localStorage.setItem('duringRunDefaultAction', JSON.stringify('queue'))),
);

const uniqueLabel = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

type Pane = { chat: Locator; form: Locator; url: string };

async function startChat(page: Page, label: string): Promise<string> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  const response = await sendMessageAndWaitForCompletion(page, replyPrompt(label));
  expect(response.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible();
  return page.url();
}

async function openBeside(page: Page, url: string) {
  await openChatHistory(page);
  const row = conversationRow(page, url);
  await clickRowMenu(row);
  await page.getByRole('menuitem', { name: 'Open beside chat' }).click();
}

const panes = {
  main: async (page: Page): Promise<Pane> => ({
    url: await startChat(page, uniqueLabel('main')),
    chat: messagesView(page),
    form: page.locator('main form').first(),
  }),
  side: async (page: Page): Promise<Pane> => {
    const label = uniqueLabel('beside');
    const url = await startChat(page, label);
    await startChat(page, uniqueLabel('on-screen'));
    await openBeside(page, url);
    const chat = page.getByRole('region', { name: 'Side chat' });
    await expect(chat).toContainText(replyText(label), { timeout: 30_000 });
    return { url, chat, form: chat.locator('form') };
  },
};

async function send(page: Page, form: Locator, text: string) {
  await form.getByRole('textbox', { name: 'Message input' }).click();
  await page.keyboard.insertText(text);
  await page.keyboard.press('Enter');
}

const stopButton = (form: Locator) => form.getByRole('button', { name: 'Stop generating' });

/**
 * Starts a reply, and waits until Stop is there for it. The reply before it must be over on the
 * page too: until then Stop is that reply's, and this message would only be queued behind it.
 */
async function startReply(page: Page, form: Locator, text: string) {
  await expect(stopButton(form)).toHaveCount(0);
  await Promise.all([
    page.waitForResponse(
      (response) => isAgentsStream(response) && response.request().postDataJSON()?.text === text,
    ),
    send(page, form, text),
  ]);
  await expect(stopButton(form)).toBeVisible();
}

/** Sends a message during a reply, and waits until the server holds it. */
async function queue(page: Page, form: Locator, label: string) {
  const text = replyPrompt(label);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => {
      const request = candidate.request();
      return (
        request.method() === 'POST' &&
        new URL(candidate.url()).pathname.endsWith('/api/agents/chat/queued-turns') &&
        request.postDataJSON()?.text === text
      );
    }),
    send(page, form, text),
  ]);
  expect(response.status()).toBe(202);
}

/** Keeps a stop from reaching the server until `release`, which can also make it fail. */
async function holdStop(page: Page) {
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<'pass' | 'fail'>();
  await page.route('**/api/agents/chat/abort', async (route) => {
    asked.resolve();
    if ((await gate.promise) === 'fail') {
      return route.fulfill({ status: 500, json: { code: 'ABORT_FAILED' } });
    }
    /** Sent from here rather than continued, so a page that has since gone still stops it. */
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  return { asked: asked.promise, release: gate.resolve };
}

async function stop(form: Locator, held: { asked: Promise<void> }) {
  const button = stopButton(form);
  await button.click();
  await held.asked;
  await expect(button).toHaveCount(0);
}

/** The message is in the chat once, and answered. */
async function expectSentOnce(chat: Locator, label: string) {
  await expect(chat.getByText(replyText(label), { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(chat.locator('.user-turn').filter({ hasText: replyPrompt(label) })).toHaveCount(1);
  await expect(chat.getByText(replyText(label), { exact: true })).toHaveCount(1);
}

for (const place of ['main', 'side'] as const) {
  test(`${place} chat: messages sent after Stop go out in order, one from before it stays @scenario:send-after-stop-${place}`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const { chat, form } = await panes[place](page);
    const before = uniqueLabel('before');
    const first = uniqueLabel('first');
    const second = uniqueLabel('second');
    const held = await holdStop(page);

    await startReply(page, form, `E2E_EMPTY_SLOW_REPLY:${uniqueLabel('halted')}`);
    await queue(page, form, before);
    await stop(form, held);
    await queue(page, form, first);
    await queue(page, form, second);
    held.release('pass');

    await expectSentOnce(chat, first);
    await expectSentOnce(chat, second);
    const turns = await chat.locator('.user-turn').allInnerTexts();
    expect(turns.findIndex((text) => text.includes(first))).toBeLessThan(
      turns.findIndex((text) => text.includes(second)),
    );

    const row = page.getByTestId('queued-message-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(before);
    await expect(chat.locator('.user-turn').filter({ hasText: before })).toHaveCount(0);
    await row.getByRole('button', { name: 'Send now' }).click();
    await expectSentOnce(chat, before);
  });

  test(`${place} chat: a message sent after a Stop that failed goes out when the reply ends @scenario:send-after-failed-stop-${place}`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const { chat, form } = await panes[place](page);
    const next = uniqueLabel('next');
    const held = await holdStop(page);

    await startReply(page, form, `E2E_SLOW_REPLY:${uniqueLabel('kept')}`);
    await expect(chat).toContainText('chunk-005', { timeout: 30_000 });
    await stop(form, held);
    await send(page, form, replyPrompt(next));
    held.release('fail');

    await expectSentOnce(chat, next);
    await expect(chat).toContainText('chunk-159');
    await expect(page.getByTestId('queued-message-row')).toHaveCount(0);
  });

  test(`${place} chat: a message sent after Stop goes out though its chat was left @scenario:send-after-stop-then-leave-${place}`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const { chat, form, url } = await panes[place](page);
    const next = uniqueLabel('next');
    const held = await holdStop(page);

    await startReply(page, form, `E2E_EMPTY_SLOW_REPLY:${uniqueLabel('halted')}`);
    await queue(page, form, uniqueLabel('before'));
    await stop(form, held);
    await queue(page, form, next);
    if (place === 'side') {
      await chat.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(chat).toHaveCount(0);
    } else {
      await page.getByTestId('new-chat-button').click();
      await expect(page).toHaveURL(/\/c\/new$/);
    }
    held.release('pass');

    if (place === 'side') {
      await openBeside(page, url);
    } else {
      await openChatHistory(page);
      await conversationRow(page, url).click();
      await expect(page).toHaveURL(new URL(url).pathname);
    }
    await expectSentOnce(chat, next);
  });
}

test('a message sent after Stop goes out though the page was reloaded @scenario:send-after-stop-then-reload', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const { chat, form } = await panes.main(page);
  const next = uniqueLabel('next');
  const held = await holdStop(page);

  await startReply(page, form, `E2E_EMPTY_SLOW_REPLY:${uniqueLabel('halted')}`);
  await queue(page, form, uniqueLabel('before'));
  await stop(form, held);
  await queue(page, form, next);
  await page.reload();
  held.release('pass');

  await expectSentOnce(chat, next);
});
