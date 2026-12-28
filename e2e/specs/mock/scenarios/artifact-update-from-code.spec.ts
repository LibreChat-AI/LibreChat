import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';

/**
 * An update that arrives while the Code tab is open brings Preview back on the version it
 * replaces, and the new one lands while that preview is still starting. The preview has to end on
 * the new version by itself. An older version the reader then picks stays the one on screen.
 */

/** Sandpack's static preview serves the artifact from a service worker, which the lane blocks. */
test.use({ serviceWorkers: 'allow', viewport: { width: 1280, height: 800 } });

const PREVIEW_HOST = /sandpack-static-server\.codesandbox\.io/;

const sendVersion = (page: Page, body: string) =>
  sendMessageAndWaitForCompletion(
    page,
    `E2E_ARTIFACT_VERSION:${JSON.stringify({ type: 'text/html', body })}`,
    { timeout: 60000 },
  );

test('an update that arrives on the Code tab reaches the preview @scenario:artifact-update-from-code-reaches-preview', async ({
  page,
}) => {
  test.setTimeout(150000);
  /* A slow start for every preview, so that the new version always lands during it. */
  await page.route(PREVIEW_HOST, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await sendVersion(page, '<h1>Version one</h1>');

  const pane = page.locator('#artifact-viewer');
  const heading = pane.locator('iframe').contentFrame().locator('h1');
  await expect(heading).toHaveText('Version one', { timeout: 30000 });
  await pane.getByRole('radio', { name: 'Code' }).click();
  await expect(pane.locator('#artifacts-code')).toContainText('Version one', { timeout: 30000 });

  await sendVersion(page, '<h1>Version two</h1>');
  await expect(pane.getByRole('radio', { name: 'Preview' })).toBeChecked();
  await expect(heading).toHaveText('Version two', { timeout: 30000 });

  await pane.getByRole('button', { name: 'Change version' }).click();
  await page.getByRole('menuitem', { name: 'Version 1' }).click();
  await expect(heading).toHaveText('Version one', { timeout: 30000 });
});
