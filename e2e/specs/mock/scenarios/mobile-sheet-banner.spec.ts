import { expect, test } from '../fixtures';
import type { Locator } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';

/**
 * On a phone with a site banner, mobile sheets (artifact panel and session rail) open inside the
 * app container below the banner rather than fixed to the viewport, so their top toolbars stay
 * visible and tappable even when a persistable banner wraps onto multiple lines.
 */

const TITLE = 'Monthly Report';
const BANNER_TEXT =
  'Scheduled maintenance begins tonight at 22:00 UTC. Conversations stay read-only for about 15 minutes while storage updates finish.';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** Whether a tap at the center of `control` hits that control rather than an overlay above it. */
async function isTapTarget(control: Locator): Promise<boolean> {
  return control.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return node === hit || node.contains(hit);
  });
}

async function waitForEnter(sheet: Locator): Promise<void> {
  await expect
    .poll(() =>
      sheet.evaluate((node) => {
        const host = node.parentElement ?? node;
        return host.getAnimations().length + node.getAnimations().length;
      }),
    )
    .toBe(0);
}

test(
  'mobile artifact and session sheets open below a wrapping persistable banner ' +
    '@scenario:mobile-sheet-below-banner',
  async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('hideBannerHint');
    });
    await page.route('**/api/banner', (route) =>
      route.fulfill({
        json: {
          bannerId: 'e2e-mobile-sheet-banner',
          message: `<p>${BANNER_TEXT}</p>`,
          displayFrom: new Date(Date.now() - 60_000).toISOString(),
          displayTo: new Date(Date.now() + 3_600_000).toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          isPublic: false,
          persistable: true,
        },
      }),
    );

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await requestJson<AgentDetail>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: uniqueAgentName('Mobile Banner Author'),
        tools: ['artifact_tools'],
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
      },
    });

    try {
      await page.goto(`/c/new?endpoint=agents&agent_id=${encodeURIComponent(agent.id)}`, {
        timeout: 15000,
      });
      await expect(page.getByTestId('site-banner')).toBeVisible({ timeout: 15000 });
      await sendMessageAndWaitForCompletion(
        page,
        `E2E_ARTIFACT_CALL:${JSON.stringify({
          name: 'create_artifact',
          args: {
            title: TITLE,
            kind: 'html',
            files: [{ path: 'index.html', content: '<!doctype html><h1>Monthly Report</h1>' }],
          },
        })}`,
      );

      const banner = page.getByTestId('site-banner');
      const bannerBox = await banner.boundingBox();
      expect(bannerBox).toBeTruthy();
      expect(bannerBox!.height).toBeGreaterThan(48);

      const trigger = messagesView(page).getByRole('button', {
        name: new RegExp(`${TITLE}.*Version 1`),
      });
      await expect(trigger).toBeVisible({ timeout: 15000 });
      await trigger.click();

      const sheet = page.getByRole('region', { name: TITLE });
      await expect(sheet).toBeVisible({ timeout: 15000 });
      await waitForEnter(sheet);

      const sheetBox = await sheet.boundingBox();
      expect(sheetBox).toBeTruthy();
      expect(sheetBox!.y).toBeGreaterThanOrEqual(bannerBox!.y + bannerBox!.height - 1);
      expect(sheetBox!.y + sheetBox!.height).toBeCloseTo(844, 0);

      const codeButton = sheet.getByRole('button', { name: 'Show code' });
      const closeArtifact = sheet.getByRole('button', { name: 'Close artifact' });
      expect(await isTapTarget(codeButton), 'Show code button is covered by banner').toBe(true);
      expect(await isTapTarget(closeArtifact), 'Close artifact button is covered by banner').toBe(
        true,
      );

      await codeButton.click();
      const previewButton = sheet.getByRole('button', { name: 'Preview' });
      await expect(previewButton).toBeVisible();
      expect(await isTapTarget(previewButton), 'Preview button is covered by banner').toBe(true);

      await closeArtifact.click();
      await expect(sheet).toBeHidden();

      await page.getByTestId('header-background-tasks-button').click();
      const session = page.getByTestId('session-rail');
      await expect(session).toBeVisible();
      await waitForEnter(session);

      const sessionBox = await session.boundingBox();
      expect(sessionBox).toBeTruthy();
      expect(sessionBox!.y).toBeGreaterThanOrEqual(bannerBox!.y + bannerBox!.height - 1);
      expect(sessionBox!.y + sessionBox!.height).toBeCloseTo(844, 0);

      const closeSession = session.getByRole('button', { name: 'Close session' });
      expect(await isTapTarget(closeSession), 'Close session button is covered by banner').toBe(
        true,
      );
      await closeSession.click();
      await expect(session).toBeHidden();
    } finally {
      await cleanupAgent(page, agent.id);
    }
  },
);
