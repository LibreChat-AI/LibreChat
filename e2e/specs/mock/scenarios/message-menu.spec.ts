import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';

/** The reply's "More options" menu: Fork and the two ratings open a panel beside it, and Delete
 *  reads as one of its rows. */

const uniqueLabel = (name: string) => `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const messagesView = (page: Page) => page.getByTestId('messages-view');

async function openMenu(page: Page, name: string) {
  const reply = `E2E reply ${name}`;
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  expect((await sendMessageAndWaitForCompletion(page, `E2E_REPLY:${name}`)).ok()).toBeTruthy();
  await expect(messagesView(page).getByText(reply)).toBeVisible({ timeout: 30000 });
  await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
    timeout: 30000,
  });
  const row = page.locator('.message-render').filter({ hasText: reply }).last();
  await row.hover();
  const more = row.getByRole('button', { name: 'More options' });
  return { more, row };
}

test.describe('message menu side panels', () => {
  test.setTimeout(120000);

  test('keyboard opens each panel with ArrowRight, ArrowLeft returns to its row and Escape closes the menu @scenario:message-menu-keyboard-panels', async ({
    page,
  }) => {
    /** A narrow window opens each panel under its row, where Ariakit answers ArrowDown, not ArrowRight. */
    test.skip((page.viewportSize()?.width ?? 0) < 768, 'panels open below their row');
    const { more } = await openMenu(page, uniqueLabel('menu-keyboard'));
    await more.focus();
    await more.press('Enter');
    await expect(page.getByRole('menu', { name: 'More options' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    const fork = page.getByRole('menuitem', { name: 'Fork', exact: true });
    await expect(fork).toBeFocused();

    for (const name of ['Love this', 'Needs improvement']) {
      await page.keyboard.press('ArrowDown');
      const item = page.getByRole('menuitem', { name, exact: true });
      await expect(item).toBeFocused();
      await page.keyboard.press('ArrowRight');
      const tags = page.getByRole('menu', { name, exact: true });
      await expect(tags).toBeVisible();
      await expect(tags.getByRole('menuitem').first()).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await expect(tags).toBeHidden();
      await expect(item).toBeFocused();
    }

    await page.keyboard.press('ArrowDown');
    const usageItem = page.getByRole('menuitem', { name: 'Turn usage', exact: true });
    await expect(usageItem).toBeFocused();
    await page.keyboard.press('ArrowRight');
    const usagePanel = page.getByRole('menu', { name: 'Turn usage', exact: true });
    await expect(usagePanel).toBeVisible();
    await expect(usagePanel.getByTestId('message-turn-usage')).toBeVisible();
    await expect(usagePanel).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(usagePanel).toBeHidden();
    await expect(usageItem).toBeFocused();

    await fork.focus();
    await page.keyboard.press('ArrowRight');
    const panel = page.getByRole('menu', { name: 'Fork', exact: true });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('radio', { name: 'Up to here' })).toBeVisible();
    await expect(panel).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'More options' })).toBeHidden();
    await expect(more).toBeFocused();
  });

  test('Tab walks the fork form inside its panel and Enter forks @scenario:message-menu-fork-tab', async ({
    page,
  }) => {
    const { more } = await openMenu(page, uniqueLabel('menu-fork-tab'));
    await more.click();
    await page.getByRole('menuitem', { name: 'Fork', exact: true }).click();
    const panel = page.getByRole('menu', { name: 'Fork', exact: true });
    await expect(panel).toBeVisible();
    await panel.getByRole('radio', { name: 'Up to here' }).focus();
    await page.keyboard.press('Tab');
    await expect(
      panel.getByRole('radiogroup', { name: 'Include' }).getByRole('radio', { checked: true }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('switch', { name: 'Leave out files' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('checkbox', { name: "Don't ask again" })).toBeFocused();
    await page.keyboard.press('Tab');
    const submit = panel.getByRole('button', { name: 'Fork', exact: true });
    await expect(submit).toBeFocused();
    const [request] = await Promise.all([
      page.waitForRequest(
        (req) => req.method() === 'POST' && req.url().includes('/api/convos/fork'),
        {
          timeout: 30000,
        },
      ),
      page.keyboard.press('Enter'),
    ]);
    expect(request.postDataJSON()).toMatchObject({ splitAtTarget: false });
  });

  test('rows carry no tooltip and Delete message shares their row style @scenario:message-menu-rows', async ({
    page,
  }) => {
    const { more } = await openMenu(page, uniqueLabel('menu-rows'));
    await more.click();
    const remove = page.getByRole('menuitem', { name: 'Delete message' });
    const fork = page.getByRole('menuitem', { name: 'Fork', exact: true });
    await remove.hover();
    await page.waitForTimeout(1200);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await page.mouse.move(0, 0);
    const paint = (locator: typeof remove) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          weight: style.fontWeight,
          size: style.fontSize,
          height: element.getBoundingClientRect().height,
        };
      });
    const [rest, other] = [await paint(remove), await paint(fork)];
    expect(rest.background).toBe('rgba(0, 0, 0, 0)');
    expect(rest.weight).toBe(other.weight);
    expect(rest.size).toBe(other.size);
    expect(Math.abs(rest.height - other.height)).toBeLessThan(2);
  });

  test('Fork fits without inner scroll and every panel shares the menu corners @scenario:message-menu-panels-layout', async ({
    page,
  }) => {
    test.skip(
      (page.viewportSize()?.width ?? 0) < 768,
      'side panels align beside the menu on desktop',
    );
    const { more } = await openMenu(page, uniqueLabel('menu-layout'));
    await more.click();
    const main = page.getByRole('menu', { name: 'More options' });
    await expect(main).toBeVisible();

    await page.getByRole('menuitem', { name: 'Fork', exact: true }).click();
    const fork = page.getByRole('menu', { name: 'Fork', exact: true });
    await expect(fork).toBeVisible();

    const measure = (locator: typeof main) =>
      locator.evaluate((el) => {
        const style = getComputedStyle(el);
        const item = el.querySelector<HTMLElement>('[role="menuitem"]');
        return {
          radius: style.borderRadius,
          padding: style.padding,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          itemRadius: item ? getComputedStyle(item).borderRadius : null,
        };
      });

    const mainMetrics = await measure(main);
    const forkMetrics = await measure(fork);
    expect(forkMetrics.scrollHeight).toBeLessThanOrEqual(forkMetrics.clientHeight);
    expect(forkMetrics.radius).toBe(mainMetrics.radius);
    expect(forkMetrics.padding).toBe(mainMetrics.padding);

    await page.getByRole('menuitem', { name: 'Needs improvement', exact: true }).click();
    const feedback = page.getByRole('menu', { name: 'Needs improvement', exact: true });
    await expect(feedback).toBeVisible();
    const feedbackMetrics = await measure(feedback);
    expect(feedbackMetrics.radius).toBe(mainMetrics.radius);
    expect(feedbackMetrics.padding).toBe(mainMetrics.padding);
    expect(feedbackMetrics.itemRadius).toBe(mainMetrics.itemRadius);

    await page.getByRole('menuitem', { name: 'Turn usage', exact: true }).click();
    const usagePanel = page.getByRole('menu', { name: 'Turn usage', exact: true });
    await expect(usagePanel).toBeVisible();
    await expect(usagePanel.getByTestId('message-turn-usage')).toBeVisible();
    const usageMetrics = await measure(usagePanel);
    expect(usageMetrics.radius).toBe(mainMetrics.radius);
    expect(usageMetrics.padding).toBe(mainMetrics.padding);
    expect(usageMetrics.scrollHeight).toBeLessThanOrEqual(usageMetrics.clientHeight);
    const [mainBox, usageBox] = [await main.boundingBox(), await usagePanel.boundingBox()];
    expect(usageBox!.x).toBeGreaterThanOrEqual(mainBox!.x + mainBox!.width);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await usagePanel.evaluate((el) => {
      const style = getComputedStyle(el);
      return { transitionDuration: style.transitionDuration, scale: style.scale };
    });
    expect(reduced.transitionDuration).toBe('0s');
    expect(['1', 'none']).toContain(reduced.scale);
  });

  test('a rating chosen in its panel is saved and the rated row takes focus @scenario:message-menu-rating', async ({
    page,
  }) => {
    const { more } = await openMenu(page, uniqueLabel('menu-rating'));
    await more.click();
    await page.getByRole('menuitem', { name: 'Love this' }).click();
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === 'PUT' && res.url().includes('/feedback'),
        { timeout: 30000 },
      ),
      page
        .getByRole('menu', { name: 'Love this', exact: true })
        .getByRole('menuitem')
        .first()
        .click(),
    ]);
    expect(response.ok()).toBeTruthy();
    await expect(page.getByRole('menuitem', { name: 'Love this Selected' })).toBeFocused();
  });

  test('the "other" reason keeps its comment dialog open and saves the comment @scenario:message-menu-other-reason', async ({
    page,
  }) => {
    const { more } = await openMenu(page, uniqueLabel('menu-other'));
    await more.click();
    await page.getByRole('menuitem', { name: 'Needs improvement' }).click();
    await page
      .getByRole('menu', { name: 'Needs improvement', exact: true })
      .getByRole('menuitem', { name: 'Other issue' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Feedback' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox').fill('Too long');
    await page.waitForTimeout(500);
    await expect(dialog).toBeVisible();
    const [request] = await Promise.all([
      page.waitForRequest(
        (req) =>
          req.method() === 'PUT' &&
          req.url().includes('/feedback') &&
          req.postData()?.includes('Too long') === true,
        { timeout: 30000 },
      ),
      dialog.getByRole('button', { name: 'Save' }).click(),
    ]);
    expect(request.postDataJSON()).toMatchObject({ feedback: { rating: 'thumbsDown' } });
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('menuitem', { name: 'Needs improvement Selected' })).toBeFocused();
  });

  test.describe('touch', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test('taps open the panels and a tap inside one acts @scenario:message-menu-touch', async ({
      page,
    }) => {
      const { more } = await openMenu(page, uniqueLabel('menu-touch'));
      await more.tap();
      const usageRow = page.getByRole('menuitem', { name: 'Turn usage', exact: true });
      await usageRow.tap();
      const usagePanel = page.getByRole('menu', { name: 'Turn usage', exact: true });
      await expect(usagePanel).toBeInViewport({ ratio: 1 });
      await expect(usagePanel.getByTestId('message-turn-usage')).toBeVisible();
      const [rowBox, usagePanelBox] = [
        await usageRow.boundingBox(),
        await usagePanel.boundingBox(),
      ];
      expect(usagePanelBox!.y).toBeGreaterThanOrEqual(rowBox!.y);
      await page.keyboard.press('Escape');
      await more.tap();
      await page.getByRole('menuitem', { name: 'Fork', exact: true }).tap();
      const panel = page.getByRole('menu', { name: 'Fork', exact: true });
      await expect(panel).toBeInViewport({ ratio: 1 });
      await panel.getByRole('radio', { name: 'From here on' }).tap();
      const [request] = await Promise.all([
        page.waitForRequest(
          (req) => req.method() === 'POST' && req.url().includes('/api/convos/fork'),
          { timeout: 30000 },
        ),
        panel.getByRole('button', { name: 'Fork', exact: true }).tap(),
      ]);
      expect(request.postDataJSON()).toMatchObject({ splitAtTarget: true });
    });
  });
});
