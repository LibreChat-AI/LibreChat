import { PermissionBits } from 'librechat-data-provider';
import type { Locator, Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';
import { expect, test } from '../fixtures';
import { openPanel } from './panels';

const LONG_DESC =
  'Erlaubt das Durchsuchen der Uni-Webseite, der Personensuche, des Vorlesungsverzeichnisses, der Bibliotheksbestaende, der Raumbelegung und der internen Dokumentationen fuer alle Fachbereiche, Institute und zentralen Einrichtungen der Universitaet';
const SHORT_DESC = 'Local notes';

async function stubMcpServers(page: Page, effectivePermissions = 0) {
  await page.route('**/api/mcp/servers', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        'uni-search': {
          title: 'Uni Search',
          description: LONG_DESC,
          type: 'streamable-http',
          url: 'https://mcp.uni.example/search',
          chatMenu: true,
          dbId: 'e2e-uni-search',
          effectivePermissions,
        },
        'quick-notes': {
          title: 'Quick Notes',
          description: SHORT_DESC,
          type: 'streamable-http',
          url: 'https://mcp.uni.example/notes',
          chatMenu: true,
          dbId: 'e2e-quick-notes',
          effectivePermissions,
        },
      }),
    });
  });

  if (effectivePermissions > 0) {
    await page.route('**/api/permissions/*/effective/all', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          'e2e-uni-search': effectivePermissions,
          'e2e-quick-notes': effectivePermissions,
        }),
      });
    });
  }

  await page.route('**/api/mcp/connection/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        connectionStatus: {
          'uni-search': { requiresOAuth: false, connectionState: 'connected' },
          'quick-notes': { requiresOAuth: false, connectionState: 'connected' },
        },
      }),
    });
  });
}

async function hoverElement(page: Page, locator: Locator) {
  await locator.hover();
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error('Expected element to have a bounding box');
  }
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
}

test.describe('MCP server description tooltips and wrapping', () => {
  test('sidebar reveals truncated description on hover and keyboard focus @scenario:mcp-sidebar-truncated-description-tooltip', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const viewport = page.viewportSize();
    test.skip((viewport?.width ?? 0) < 768, 'Desktop hover and keyboard scenario');

    await stubMcpServers(page);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openPanel(page, 'mcp-builder', 'MCP Settings');

    const longDesc = page.getByText(LONG_DESC, { exact: true }).first();
    const shortDesc = page.getByText(SHORT_DESC, { exact: true }).first();
    await expect(longDesc).toBeVisible({ timeout: 15000 });
    await expect(shortDesc).toBeVisible();

    await expect(longDesc).toHaveAttribute('tabindex', '0');
    await expect(shortDesc).not.toHaveAttribute('tabindex');

    await hoverElement(page, shortDesc);
    await page.waitForTimeout(700);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverElement(page, longDesc);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_DESC, { timeout: 5000 });

    await page.mouse.move(640, 400);
    await expect(page.getByRole('tooltip')).toHaveCount(0, { timeout: 5000 });

    await page.keyboard.press('Tab');
    await longDesc.focus();
    await expect(page.locator('[role="tooltip"]:not([inert])')).toHaveText(LONG_DESC, {
      timeout: 5000,
    });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('tooltip')).toHaveCount(0, { timeout: 5000 });
  });

  test('mobile sidebar wraps long MCP descriptions onto two lines @scenario:mcp-sidebar-mobile-description-wraps', async ({
    page,
  }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 390, height: 844 });
    await stubMcpServers(page);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await openPanel(page, 'mcp-builder', 'MCP Settings');

    const longDesc = page.getByText(LONG_DESC, { exact: true }).first();
    const shortDesc = page.getByText(SHORT_DESC, { exact: true }).first();
    await expect(longDesc).toBeVisible({ timeout: 15000 });
    await expect(shortDesc).toBeVisible();

    const longBox = await longDesc.boundingBox();
    const shortBox = await shortDesc.boundingBox();
    expect(longBox).not.toBeNull();
    expect(shortBox).not.toBeNull();
    expect(longBox!.height).toBeGreaterThan(shortBox!.height * 1.5);
  });

  test('workspace tile reveals truncated description on hover and stays clickable @scenario:mcp-workspace-tile-description-tooltip', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const viewport = page.viewportSize();
    test.skip((viewport?.width ?? 0) < 768, 'Desktop workspace tile scenario');

    await page.addInitScript(() => {
      localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    });
    await stubMcpServers(page, PermissionBits.VIEW | PermissionBits.EDIT);
    await page.goto('/workspace/mcp-builder', { timeout: 15000 });

    const longDesc = page.getByText(LONG_DESC, { exact: true }).first();
    await expect(longDesc).toBeVisible({ timeout: 15000 });

    await hoverElement(page, longDesc);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_DESC, { timeout: 5000 });

    await longDesc.click();
    await expect(page).toHaveURL(/server=uni-search/, { timeout: 10000 });
  });

  test('composer palette reveals truncated descriptions and keeps selection working @scenario:mcp-palette-truncated-description-tooltip', async ({
    page,
  }) => {
    test.setTimeout(60000);
    await stubMcpServers(page);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    await page.getByTestId('composer-palette-button').click();
    const palette = page.getByRole('dialog', { name: 'Attach and tools', exact: true });
    await expect(palette).toBeVisible();

    const search = palette.getByTestId('composer-palette-search');
    await search.fill('Uni');

    const longDesc = palette.getByText(LONG_DESC, { exact: true }).first();
    await expect(longDesc).toBeVisible({ timeout: 15000 });
    await expect(longDesc).not.toHaveAttribute('tabindex');

    const isMobilePalette = await page.evaluate(
      () => window.matchMedia('(max-width: 767px), (pointer: coarse)').matches,
    );
    if (!isMobilePalette) {
      await palette.evaluate((el) =>
        Promise.all(
          el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined)),
        ),
      );
      await hoverElement(page, longDesc);
      await expect(page.getByRole('tooltip')).toHaveText(LONG_DESC, { timeout: 5000 });
    } else {
      await expect(longDesc).toHaveClass(/line-clamp-2/);
    }

    await longDesc.click();
    const chip = page.getByRole('listitem', { name: 'Uni Search', exact: true });
    await expect(chip).toBeVisible({ timeout: 10000 });
  });
});
