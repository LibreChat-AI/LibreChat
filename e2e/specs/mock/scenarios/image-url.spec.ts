import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ask, uniqueLabel, serverRequests, withImageAgent } from '../images.helpers';
import { messagesView } from '../helpers';

/**
 * The fake model calls the real OpenAI image tools for `E2E_OAI_IMAGE:<action>:<mode>:<label>`,
 * and `IMAGE_GEN_OAI_BASEURL` points at `e2e/setup/fake-flux-server.js`, which answers with an
 * image URL instead of base64 and records each request and whether it carried the API key.
 */

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

/** The pixel widths of the generated images the chat has loaded, oldest first. */
function imageWidths(page: Page) {
  return messagesView(page)
    .locator('img[src*="/images/"]:visible')
    .evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth));
}

test('an image the server returns as a URL appears in the chat, when generated and when edited @scenario:image-url-generate-and-edit', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  await withImageAgent(page, async () => {
    await ask(page, `generate:url:${label}`, `E2E image generate done for ${label}.`);
    await expect.poll(() => imageWidths(page)).toEqual([8]);
    await ask(page, `edit:url:${label}`, `E2E image edit done for ${label}.`);
    await expect.poll(() => imageWidths(page)).toEqual([8, 16]);
    await page.reload();
    await expect.poll(() => imageWidths(page)).toEqual([8, 16]);
  });

  const downloads = (await serverRequests(request, label)).filter(
    (entry) => entry.method === 'GET',
  );
  expect(downloads).toHaveLength(2);
  expect(downloads.some((entry) => entry.hasKey)).toBe(false);
});

test('an image URL on another private address shows no image and is never requested @scenario:image-url-private-address-refused', async ({
  page,
  request,
}) => {
  const label = uniqueLabel();
  await withImageAgent(page, async () => {
    await ask(page, `generate:foreign:${label}`, `E2E image generate refused for ${label}.`);
    await expect.poll(() => imageWidths(page)).toEqual([]);
  });

  const requests = await serverRequests(request, label);
  expect(requests.filter((entry) => entry.method === 'GET')).toHaveLength(0);
});
