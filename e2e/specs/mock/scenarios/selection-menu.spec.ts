import type { Page } from '@playwright/test';
import {
  replyText,
  sendMessage,
  messagesView,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import en from '../../../../client/src/locales/en/translation.json';
import { startChat, uniqueLabel } from './side-chat.helpers';
import { expect, test } from '../fixtures';

/**
 * What the menu for selected text does beyond quoting (`quotes.spec.ts`): ask about the passage
 * in a side chat, and reply to it, typed or by voice. Neither adds a turn to the chat on screen
 * until the message is sent.
 */
test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });

const menuButton = (page: Page, name: string) =>
  page.getByTestId('selection-menu').getByRole('button', { name, exact: true });
const mainForm = (page: Page) => page.locator('main form').first();
const sideChat = (page: Page) => page.getByRole('region', { name: en.com_ui_side_chat_panel });

/** Double-clicks the first word of a reply on screen and waits for the menu. */
async function selectWord(page: Page, text: string) {
  const reply = messagesView(page).getByText(text).first();
  await reply.scrollIntoViewIfNeeded();
  await reply.dblclick({ position: { x: 8, y: 10 } });
  await expect(menuButton(page, en.com_ui_quote)).toBeVisible();
  const word = await page.evaluate(() => window.getSelection()?.toString().trim() ?? '');
  expect(word).not.toBe('');
  return word;
}

const bubble = (page: Page) => page.getByRole('dialog', { name: en.com_ui_quote_reply });
const replyField = (page: Page) =>
  page.getByRole('textbox', { name: en.com_ui_quote_reply_placeholder });

const isFork = (url: string) => new URL(url).pathname === '/api/convos/fork';

test('a passage is asked about in a side chat that knows the whole chat @scenario:selection-asked-in-side-chat', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const first = uniqueLabel('ask-first');
  const second = uniqueLabel('ask-second');
  const url = await startChat(page, first);
  await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${second}`);
  await expect(messagesView(page).getByText(replyText(second))).toBeVisible();

  let forks = 0;
  page.on('request', (request) => {
    forks += isFork(request.url()) ? 1 : 0;
  });

  const word = await selectWord(page, replyText(first));
  await menuButton(page, en.com_ui_side_chat_ask).click();
  const beside = sideChat(page);
  await expect(beside).toContainText(replyText(first), { timeout: 30_000 });
  await expect(beside).toContainText(replyText(second));
  await expect(beside.getByTestId('composer-chip-quote')).toHaveCount(1);
  await expect(beside.getByTestId('composer-chip-quote')).toContainText(word);
  await expect(beside.getByRole('textbox', { name: 'Message input' })).toBeFocused();
  await expect(page.getByTestId('selection-menu').first()).toBeHidden();

  /** Another passage goes to the side chat already open. */
  const reply = messagesView(page).getByText(replyText(first)).first();
  await reply.click({ clickCount: 3 });
  await menuButton(page, en.com_ui_side_chat_ask).click();
  await expect(beside.getByTestId('composer-chip-quote')).toHaveCount(2);
  expect(forks).toBe(1);

  /** A turn later than the side chat's copy takes a new one, which knows it. */
  const third = uniqueLabel('ask-third');
  await mainForm(page).getByRole('textbox', { name: 'Message input' }).fill(`E2E_REPLY:${third}`);
  await page.keyboard.press('Enter');
  await expect(messagesView(page).getByText(replyText(third))).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
  await selectWord(page, replyText(third));
  await menuButton(page, en.com_ui_side_chat_ask).click();
  await expect(beside).toContainText(replyText(third), { timeout: 30_000 });
  await expect(beside.getByTestId('composer-chip-quote')).toHaveCount(1);
  expect(forks).toBe(2);

  /** The chat on screen is as it was. */
  expect(page.url()).toBe(url);
  await expect(messagesView(page).getByText(replyText(second))).toBeVisible();
  await expect(mainForm(page).getByTestId('composer-chip-quote')).toHaveCount(0);
});

test('a passage of an answer still being written is asked about with the turns before it @scenario:selection-asked-while-writing', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel('ask-writing');
  await startChat(page, label);
  await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
  await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 30_000 });
  await selectWord(page, `E2E slow reply ${label}`);
  await menuButton(page, en.com_ui_side_chat_ask).click();
  await expect(sideChat(page)).toContainText(replyText(label), { timeout: 30_000 });
  await expect(sideChat(page)).not.toContainText('chunk-010');
  await expect(sideChat(page).getByTestId('composer-chip-quote')).toHaveCount(1);
  await page.getByRole('button', { name: 'Stop generating' }).first().click();
});

test('a side chat of a temporary chat is temporary too, and in no list @scenario:selection-asked-in-temporary-chat', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel('ask-temporary');
  await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await page.getByRole('button', { name: en.com_ui_temporary }).click();
  await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${label}`);
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible();

  const forked = page.waitForResponse((response) => isFork(response.url()));
  await selectWord(page, replyText(label));
  await menuButton(page, en.com_ui_side_chat_ask).click();
  await expect(sideChat(page)).toContainText(replyText(label), { timeout: 30_000 });
  const { conversation } = await (await forked).json();
  expect(conversation.isTemporary).toBe(true);

  const id = conversation.conversationId;
  await expect(page.locator(`[data-testid="convo-item"][href*="${id}"]`)).toHaveCount(0);
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/convos');
  await page.reload();
  expect(JSON.stringify(await (await listed).json())).not.toContain(id);
});

test('a side chat that cannot be opened says so and can be asked for again @scenario:selection-side-chat-failure', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel('ask-fails');
  await startChat(page, label);
  await page.route('**/api/convos/fork*', (route) => route.fulfill({ status: 500, json: {} }));
  await selectWord(page, replyText(label));
  await menuButton(page, en.com_ui_side_chat_ask).click();
  await expect(page.getByText(en.com_ui_side_chat_ask_error).first()).toBeVisible();
  await expect(sideChat(page)).toBeHidden();

  await page.unroute('**/api/convos/fork*');
  await menuButton(page, en.com_ui_side_chat_ask).click();
  await expect(sideChat(page)).toContainText(replyText(label), { timeout: 30_000 });
});

test('a side chat that arrives after the reader left the chat opens nothing @scenario:selection-side-chat-left', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel('ask-left');
  await startChat(page, label);
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/convos/fork*', async (route) => {
    await held;
    await route.continue();
  });
  await selectWord(page, replyText(label));
  const ask = menuButton(page, en.com_ui_side_chat_ask);
  await ask.click();
  await expect(ask).toHaveAttribute('aria-busy', 'true');

  await page
    .getByRole('link', { name: 'New chat', exact: true })
    .or(page.getByRole('button', { name: 'New chat', exact: true }))
    .first()
    .click();
  await expect(page).toHaveURL(/\/c\/new/);
  const forked = page.waitForResponse((response) => isFork(response.url()));
  answer();
  expect((await forked).ok()).toBeTruthy();
  await page.waitForTimeout(500);
  await expect(sideChat(page)).toBeHidden();
  await expect(page).toHaveURL(/\/c\/new/);
});

test.describe('dictating a reply', () => {
  /** `allowed: false` answers the microphone as a browser does once the reader has blocked it. */
  async function useMicrophone(page: Page, allowed: boolean) {
    await page.route('**/api/files/speech/config/get', (route) =>
      route.fulfill({ json: { sttExternal: true, engineSTT: 'external', speechToText: true } }),
    );
    await page.route('**/api/files/speech/stt', (route) =>
      route.fulfill({ json: { text: 'dictated about the passage' } }),
    );
    await page.addInitScript((granted) => {
      for (const [key, value] of Object.entries({
        engineSTT: 'external',
        speechToText: true,
        autoTranscribeAudio: false,
        autoSendText: -1,
      })) {
        localStorage.setItem(key, JSON.stringify(value));
      }
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: async () => {
          if (!granted) {
            throw new DOMException('Permission denied', 'NotAllowedError');
          }
          const context = new AudioContext();
          const output = context.createMediaStreamDestination();
          const tone = context.createOscillator();
          tone.connect(output);
          tone.start();
          return output.stream;
        },
      });
    }, allowed);
  }

  test('records into the field for the reply, not into the message box @scenario:selection-dictated-reply', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await useMicrophone(page, true);
    const label = uniqueLabel('dictate');
    await startChat(page, label);
    const word = await selectWord(page, replyText(label));
    await menuButton(page, en.com_ui_dictate_reply).click();

    const stop = bubble(page).getByRole('button', { name: en.com_ui_stop, exact: true });
    await expect(stop).toBeVisible();
    await expect(bubble(page)).toContainText(word);
    /** The one microphone is taken, so the message box says so instead of recording too. */
    await mainForm(page).getByRole('button', { name: en.com_ui_use_micrphone }).click();
    await expect(page.getByText(en.com_ui_speech_in_use).first()).toBeVisible();

    await page.waitForTimeout(1000);
    await stop.click();
    await expect(replyField(page)).toHaveValue('dictated about the passage');
    await expect(replyField(page)).toBeFocused();
    await expect(mainForm(page).getByTestId('text-input')).toHaveValue('');
    await expect(mainForm(page).getByTestId('composer-chip-quote')).toHaveCount(0);

    /** Enter during a take adds the reply once its words are in. */
    await bubble(page).getByRole('button', { name: en.com_ui_dictate_reply }).click();
    await expect(stop).toBeVisible();
    await page.waitForTimeout(1000);
    await replyField(page).press('Enter');
    await expect(bubble(page)).toHaveCount(0);
    await expect(mainForm(page).getByTestId('composer-chip-quote')).toContainText(
      'dictated about the passage dictated about the passage',
    );
  });

  test('says at the field when the microphone is blocked, which can still be typed in @scenario:selection-dictation-blocked', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await useMicrophone(page, false);
    const label = uniqueLabel('dictate-blocked');
    await startChat(page, label);
    await selectWord(page, replyText(label));
    await menuButton(page, en.com_ui_dictate_reply).click();
    await expect(bubble(page).getByRole('alert')).toHaveText(en.com_ui_microphone_unavailable);
    await expect(replyField(page)).toBeFocused();
    await page.keyboard.type('typed instead');
    await page.keyboard.press('Enter');
    await expect(mainForm(page).getByTestId('composer-chip-quote')).toContainText('typed instead');
  });
});

test('passages are replied to one by one and go out together @scenario:selection-replies', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const first = uniqueLabel('reply-first');
  const second = uniqueLabel('reply-second');
  await startChat(page, first);
  await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${second}`);
  const chips = mainForm(page).getByTestId('composer-chip-quote');
  const input = mainForm(page).getByRole('textbox', { name: 'Message input' });

  const quoteLine = async (text: string) => {
    const line = messagesView(page).getByText(replyText(text)).last();
    await line.scrollIntoViewIfNeeded();
    await line.click({ clickCount: 3 });
    await menuButton(page, en.com_ui_quote).click();
    await expect(replyField(page)).toBeFocused();
  };

  await quoteLine(first);
  await page.keyboard.type('about the first');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('```');
  await page.keyboard.press('Enter');
  await expect(chips).toHaveCount(1);
  await expect(input).toBeFocused();

  /** Closed by accident: what was typed is there again with the same passage. */
  await quoteLine(second);
  await page.keyboard.type('half a thought');
  await page.keyboard.press('Escape');
  await expect(bubble(page)).toHaveCount(0);
  await expect(chips).toHaveCount(1);
  await quoteLine(second);
  await expect(replyField(page)).toHaveValue('half a thought');
  await page.keyboard.press('Enter');
  await expect(chips).toHaveCount(2);

  /** Changed at its chip. */
  await chips
    .nth(1)
    .getByRole('button', { name: /edit the reply/i })
    .click();
  await expect(replyField(page)).toHaveValue('half a thought');
  await replyField(page).fill('a whole thought');
  await page.keyboard.press('Enter');
  await expect(chips.nth(1)).toContainText('a whole thought');

  /** The caret is in the message box, and the replies are enough to send. */
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('');
  await page.keyboard.press('Enter');
  await expect(chips).toHaveCount(0);

  const sent = messagesView(page).locator('.message-render').filter({ hasText: 'a whole thought' });
  const check = async () => {
    await expect(sent.locator('blockquote')).toHaveCount(2);
    await expect(sent.locator('blockquote').first()).toContainText(replyText(first));
    await expect(sent.locator('blockquote').last()).toContainText(replyText(second));
    /** The code block left open in the first reply ends with it. */
    await expect(sent.locator('p', { hasText: 'a whole thought' })).toBeVisible();
  };
  await check();
  await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
  await page.reload();
  await check();
});

test('a reply alone can be sent while an answer is still being written @scenario:selection-reply-while-writing', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel('reply-during');
  await startChat(page, label);
  await sendMessage(page, `E2E_SLOW_REPLY:${uniqueLabel('slow')}`);
  await expect(messagesView(page).getByText('chunk-003')).toBeVisible({ timeout: 20_000 });
  await selectWord(page, replyText(label));
  await menuButton(page, en.com_ui_quote).click();
  await page.keyboard.type('said meanwhile');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
  await expect(mainForm(page).getByTestId('composer-chip-quote')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(mainForm(page).getByTestId('composer-chip-quote')).toHaveCount(0);
  await expect(page.getByText('said meanwhile').first()).toBeVisible();
});

test('a reply in the side chat goes to its own message box @scenario:selection-reply-in-side-chat', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel('reply-beside');
  await startChat(page, label);
  await selectWord(page, replyText(label));
  await menuButton(page, en.com_ui_side_chat_ask).click();
  const beside = sideChat(page);
  const line = beside.getByText(replyText(label)).last();
  await expect(line).toBeVisible({ timeout: 30_000 });
  await line.click({ clickCount: 3 });
  await page.getByRole('button', { name: en.com_ui_quote, exact: true }).click();
  await page.keyboard.type('only here');
  await page.keyboard.press('Enter');
  await expect(beside.getByTestId('composer-chip-quote')).toHaveCount(2);
  await expect(beside.getByTestId('composer-chip-quote').last()).toContainText('only here');
  await expect(beside.getByRole('textbox', { name: 'Message input' })).toBeFocused();
  await expect(mainForm(page).getByTestId('composer-chip-quote')).toHaveCount(0);
});

test.describe('replying on a small phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

  for (const direction of ['ltr', 'rtl'] as const) {
    test(`stays on screen above the keyboard, ${direction} @scenario:selection-reply-phone-${direction}`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const label = uniqueLabel('reply-phone');
      await startChat(page, label);
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      const line = messagesView(page).getByText(replyText(label)).first();
      await line.tap();
      await line.evaluate((element) => window.getSelection()?.selectAllChildren(element));
      await menuButton(page, en.com_ui_quote).tap();
      await expect(replyField(page)).toBeFocused();

      /** The keyboard takes its part of the page. */
      await page.setViewportSize({ width: 320, height: 330 });
      const inside = async () => {
        const box = await bubble(page).boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(320);
        expect(box!.y + box!.height).toBeLessThanOrEqual(330);
      };
      await expect(inside).toPass();
      await replyField(page).fill('one\ntwo\nthree\nfour\nfive\nsix\nseven');
      await expect(inside).toPass();
      await expect(replyField(page)).toBeFocused();
      await bubble(page).getByRole('button', { name: en.com_ui_quote_reply_add }).tap();
      await expect(mainForm(page).getByTestId('composer-chip-quote')).toHaveCount(1);
    });
  }
});
