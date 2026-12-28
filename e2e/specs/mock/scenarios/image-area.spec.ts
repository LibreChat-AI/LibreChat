import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { ask, uniqueLabel, serverRequests, withImageAgent } from '../images.helpers';
import { messagesView } from '../helpers';

/**
 * A generated image is opened, an area of it is selected and described, and the edit the image
 * tool makes is shown beside the original. The fake image server records whether the edit
 * carried a mask.
 */

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

test('a selected area of an image is edited and shown beside the original @scenario:image-area-edit', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  await withImageAgent(page, async () => {
    await ask(page, `generate:url:${label}`, `E2E image generate done for ${label}.`);
    await messagesView(page)
      .getByRole('button', { name: /^View .* in dialog$/ })
      .click();

    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Edit area' }).click();
    await dialog
      .getByRole('textbox', { name: 'Describe the change' })
      .fill(`E2E_OAI_IMAGE:edit:url:${label}`);
    const send = dialog.getByRole('button', { name: 'Send message' });
    await expect(send).toBeDisabled();

    await dialog.getByRole('radio', { name: 'Rectangle' }).click();
    await dialog.getByRole('application').press('Enter');
    await send.click();

    await expect(dialog.getByRole('radio', { name: 'Original' })).toBeVisible({ timeout: 30000 });
    /* The version switch takes the focus, so no tooltip opens by itself. */
    await expect(dialog.getByRole('radio', { name: 'New' })).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
  });

  const edits = (await serverRequests(request, label)).filter(
    (entry) => entry.method === 'POST' && entry.path.endsWith('/edits'),
  );
  expect(edits).toHaveLength(1);
  expect(edits[0].hasMask).toBe(true);
});

/** Sends a selected area of the generated image from the editor, with `prompt` as the change. */
async function sendArea(page: Page, prompt: string) {
  await messagesView(page)
    .getByRole('button', { name: /^View .* in dialog$/ })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Edit area' }).click();
  await dialog.getByRole('textbox', { name: 'Describe the change' }).fill(prompt);
  await dialog.getByRole('radio', { name: 'Rectangle' }).click();
  await dialog.getByRole('application').press('Enter');
  await dialog.getByRole('button', { name: 'Send message' }).click();
  return dialog;
}

const editsOf = async (request: APIRequestContext, label: string) =>
  (await serverRequests(request, label)).filter(
    (entry) => entry.method === 'POST' && entry.path.endsWith('/edits'),
  );

test('a message whose area was never saved keeps it when regenerated @scenario:image-area-resend', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  await withImageAgent(page, async () => {
    await ask(page, `generate:url:${label}`, `E2E image generate done for ${label}.`);
    await page.route('**/api/agents/chat/agents', (route) =>
      route.fulfill({ status: 500, json: { code: 'image_edit_check_failed' } }),
    );
    const dialog = await sendArea(page, `E2E_OAI_IMAGE:edit:url:${label}`);
    await expect(dialog.getByRole('button', { name: 'Retry' })).toBeVisible();
    await page.unroute('**/api/agents/chat/agents');

    await dialog.getByRole('button', { name: 'Back' }).click();
    await dialog.getByRole('button', { name: 'Close' }).click();
    const reply = messagesView(page).locator('.message-render').last();
    await reply.hover();
    await reply.getByRole('button', { name: 'Regenerate', exact: true }).click();
    await expect(messagesView(page).getByText(`E2E image edit done for ${label}.`)).toBeVisible({
      timeout: 30000,
    });
  });

  const edits = await editsOf(request, label);
  expect(edits).toHaveLength(1);
  expect(edits[0].hasMask).toBe(true);
});

test('retrying a failed edit answers the same message again @scenario:image-area-retry', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  const prompt = `E2E_OAI_IMAGE:edit:foreign:${label}`;
  await withImageAgent(page, async () => {
    await ask(page, `generate:url:${label}`, `E2E image generate done for ${label}.`);
    const dialog = await sendArea(page, prompt);
    const retry = dialog.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible({ timeout: 30000 });
    await retry.click();
    await expect.poll(async () => (await editsOf(request, label)).length).toBe(2);
    await expect(retry).toBeVisible({ timeout: 30000 });

    await dialog.getByRole('button', { name: 'Back' }).click();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(messagesView(page).getByText('2 / 2')).toBeVisible();
    await expect(messagesView(page).getByText(prompt)).toHaveCount(1);
  });

  const edits = await editsOf(request, label);
  expect(edits.map((entry) => entry.hasMask)).toEqual([true, true]);
});
