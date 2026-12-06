import { expect, test } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

async function selectTab(
  dialog: ReturnType<import('@playwright/test').Page['getByRole']>,
  name: string,
) {
  const back = dialog.getByRole('button', { name: 'Back', exact: true });
  if (await back.isVisible()) {
    await back.click();
  }
  await dialog.getByRole('tab', { name, exact: true }).click();
}

test('settings hints are cleaned up and InfoHoverCard supports focus, Escape, and tap @scenario:info-hovercard-settings', async ({
  page,
}, testInfo) => {
  const isTouch = testInfo.project.use.hasTouch === true;

  await page.goto(NEW_CHAT_PATH);
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('tab', { name: 'General', exact: true })).toBeVisible();

  // Point 1: General > Notifications has no info hint buttons
  await selectTab(dialog, 'General');
  for (const label of [
    'Show unread count in the tab title',
    'Notify me when a reply arrives',
    'Play a sound for new replies',
  ]) {
    const row = dialog.getByText(label, { exact: true });
    if (await row.isVisible()) {
      await expect(row.locator('..').locator('button')).toHaveCount(0);
    }
  }

  // Points 2, 3, 4: Chat settings
  await selectTab(dialog, 'Chat');

  const smooth = dialog.getByText('Smooth streaming text (fade in new words)', { exact: true });
  await smooth.scrollIntoViewIfNeeded();
  await expect(smooth.locator('..').locator('button')).toHaveCount(0);

  const forkLabel = dialog.getByText('Start fork from target message by default', { exact: true });
  await forkLabel.scrollIntoViewIfNeeded();
  const forkBtn = forkLabel.locator('..').locator('button').first();
  await expect(forkBtn).toBeVisible();
  const forkHintText =
    'Copies the selected message and everything after it instead of from the start of the chat.';
  const forkHint = page.getByText(forkHintText, { exact: true });

  if (isTouch) {
    await forkBtn.tap();
    await expect(forkHint).toBeVisible();
    await forkBtn.tap();
    await expect(forkHint).toBeHidden();
  } else {
    await forkBtn.focus();
    await expect(forkHint).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(forkHint).toBeHidden();
    await expect(forkLabel).toBeVisible();
  }

  const autoSend = dialog.getByText('Send prompts immediately when selected', { exact: true });
  if (await autoSend.isVisible()) {
    await expect(autoSend.locator('..').locator('button')).toHaveCount(0);
  }

  // Point 5: Speech > Speech input preset moved into InfoHoverCard
  await selectTab(dialog, 'Speech');
  const presetLabel = dialog.getByText('Speech input preset', { exact: true });
  await presetLabel.scrollIntoViewIfNeeded();
  const presetBtn = presetLabel.locator('..').locator('button').first();
  await expect(presetBtn).toBeVisible();
  const presetCard = page
    .locator('[data-radix-popper-content-wrapper]')
    .getByText(/Enables automatic transcription/);

  if (isTouch) {
    await presetBtn.tap();
    await expect(presetCard).toBeVisible();
    // Outside tap closes the card
    await presetLabel.tap();
    await expect(presetCard).toBeHidden();
  } else {
    await presetBtn.focus();
    await expect(presetCard).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(presetCard).toBeHidden();
  }
});
