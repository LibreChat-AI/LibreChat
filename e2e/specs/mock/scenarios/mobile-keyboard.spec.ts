import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  modelSelectorTrigger,
  replyPrompt,
  replyText,
  selectMockEndpoint,
} from '../helpers';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** Playwright cannot open an OS keyboard. Change only what iOS reports to the page. */
function resizeVisualViewport(page: Page, height?: number, top = 0) {
  return page.evaluate(
    ({ height, top }) => {
      const viewport = window.visualViewport!;
      for (const [key, value] of [
        ['height', height],
        ['offsetTop', top],
        ['pageTop', window.scrollY + top],
      ] as const) {
        if (height == null) {
          Reflect.deleteProperty(viewport, key);
        } else {
          Object.defineProperty(viewport, key, { configurable: true, value });
        }
      }
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
    },
    { height, top },
  );
}

async function expectAboveKeyboard(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((node) => {
        const viewport = window.visualViewport!;
        const { top, bottom } = node.getBoundingClientRect();
        return top >= viewport.offsetTop && bottom <= viewport.offsetTop + viewport.height;
      }),
    )
    .toBe(true);
}

async function capture(page: Page, info: TestInfo, name: string) {
  const clip = await page.evaluate(() => {
    const { width, height, pageTop } = window.visualViewport!;
    return { x: 0, y: pageTop, width, height };
  });
  await info.attach(name, {
    body: await page.screenshot({ clip, animations: 'disabled' }),
    contentType: 'image/png',
  });
}

test('the mobile composer stays above the keyboard in a new and existing chat', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

  const input = page.getByRole('textbox', { name: 'Message input' });
  const send = page.getByTestId('send-button');
  const surface = page.getByTestId('composer-surface');
  const bottom = () => surface.evaluate((node) => Math.round(node.getBoundingClientRect().bottom));
  await input.tap();
  const restingBottom = await bottom();
  await resizeVisualViewport(page, 440);
  await input.fill(replyPrompt('mobile keyboard'));
  await expectAboveKeyboard(input);
  await expectAboveKeyboard(send);
  await expect(send).toBeEnabled();
  await capture(page, info, 'New chat above the keyboard');
  await send.tap();

  await resizeVisualViewport(page);
  await expect(messagesView(page).getByText(replyText('mobile keyboard'))).toBeVisible();
  await expect.poll(bottom).toBe(restingBottom);

  await input.tap();
  await input.fill('Unsent follow-up');
  await resizeVisualViewport(page, 380, 48);
  await expectAboveKeyboard(input);
  await expectAboveKeyboard(send);
  await expectAboveKeyboard(page.getByTestId('header-open-sidebar-button'));
  await capture(page, info, 'Existing chat with the visible viewport panned');

  await resizeVisualViewport(page);
  await expect.poll(bottom).toBe(restingBottom);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Unsent follow-up');
});

test('mention selection and the mobile drawer work with a reduced visible viewport', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.tap();
  await resizeVisualViewport(page, 460);
  await input.press('@');
  const mention = page.getByPlaceholder(/Mention an endpoint/);
  await expect(mention).toBeFocused();
  await mention.fill('Mock Provider C');
  const list = page.getByRole('listbox', { name: /Mention an endpoint/ });
  const provider = list.getByRole('option', { name: 'Mock Provider C', exact: true });
  await expectAboveKeyboard(mention);
  await expectAboveKeyboard(provider);
  await capture(page, info, 'Mention search above the keyboard');
  await provider.tap();
  const model = list.getByRole('option', { name: 'mock-model-c', exact: true });
  await expectAboveKeyboard(model);
  await model.tap();
  await expect(mention).toHaveCount(0);
  await expect(modelSelectorTrigger(page)).toContainText(/Mock Provider C|mock-model-c/);

  const opener = page.getByTestId('header-open-sidebar-button');
  await opener.tap();
  const drawer = page.locator('#mobile-drawer');
  const close = drawer.getByTestId('close-sidebar-button');
  await expect(close).toBeFocused();
  await expectAboveKeyboard(drawer);
  const switcher = drawer.getByTestId('panel-switcher-button');
  await switcher.tap();
  const panels = page.getByRole('menuitemcheckbox');
  const alternate = panels.filter({ hasNotText: 'Projects' }).nth(1);
  await expectAboveKeyboard(alternate);
  await capture(page, info, 'Mobile navigation and panel switcher');
  const label = (await alternate.innerText()).trim();
  await alternate.tap();
  await expect(switcher).toContainText(label);
  await expect(panels).toHaveCount(0);

  await resizeVisualViewport(page);
  await close.tap();
  await expect(drawer).toHaveCSS('visibility', 'hidden');
  await expect(opener).toBeFocused();
  await expectAboveKeyboard(input);
});
