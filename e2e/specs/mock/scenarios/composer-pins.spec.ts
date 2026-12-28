import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  mockReply,
  requestJson,
  sendMessage,
  selectMockEndpoint,
} from '../helpers';
import { expect, test, unroute } from '../fixtures';

/**
 * A pinned tool sits on the composer bar as a toggle chip: a click turns the tool on for the next
 * message, another turns it off. Pinning lives in the palette: every built-in tool row carries a
 * pin toggle, and the MCP header carries one for the MCP Servers chip. The stored pin is the
 * user's, so `interface.defaultPinnedTools` stays a seed for users who never chose.
 */

const PALETTE_NAME = 'Attach and tools';
const SEARCH_NAME = 'Search tools, skills and servers';
const MCP_SECTION = 'MCP Servers';
const MCP_PIN = 'Pin MCP Servers';
const MCP_CHIP_TEST_ID = 'composer-mcp-servers';
const FAVORITES_PATH = '/api/user/settings/favorites/tools';
const SERVERS_PATH = '/api/mcp/servers';

interface Favorite {
  itemType: string;
  itemId: string;
}

const palette = (page: Page) => page.getByRole('dialog', { name: PALETTE_NAME, exact: true });
const paletteSearch = (page: Page) =>
  palette(page).getByRole('combobox', { name: SEARCH_NAME, exact: true });
const toolChip = (page: Page, label: string) =>
  page.getByTestId('composer-active-builtin').filter({ hasText: label });
const favoritePath = (server: string) => `${FAVORITES_PATH}/mcp/${encodeURIComponent(server)}`;

/** Serve the startup config with the given pins, without changing the shared
 *  harness config every other spec reads. */
async function withDefaultPinnedTools(page: Page, defaultPinnedTools: string[] | undefined) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: { ...config, interface: { ...config.interface, defaultPinnedTools } },
    });
  });
}

/** Swaps the served pins for the next load. */
async function reseed(page: Page, defaultPinnedTools: string[] | undefined) {
  await unroute(page, '**/api/config');
  await withDefaultPinnedTools(page, defaultPinnedTools);
}

async function openMockChat(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
}

async function openPalette(page: Page) {
  await page.getByRole('button', { name: PALETTE_NAME, exact: true }).click();
  await expect(palette(page)).toBeVisible();
  await expect(paletteSearch(page)).toBeVisible();
}

async function closePalette(page: Page) {
  await page.keyboard.press('Escape');
  await expect(palette(page)).toBeHidden();
}

/** Waits until the row count holds still. While the rows are still changing, the palette keeps
 *  handing focus back to its search field, which would take it from a row action a Tab had
 *  just reached. */
async function settleRows(page: Page) {
  const rows = palette(page).locator('[data-row-key]');
  let previous = -1;
  let stableReads = 0;
  await expect
    .poll(
      async () => {
        const current = await rows.count();
        stableReads = current === previous ? stableReads + 1 : 0;
        previous = current;
        return stableReads;
      },
      { timeout: 20000, intervals: [300] },
    )
    .toBeGreaterThanOrEqual(3);
}

/** Waits for the MCP section, the catalog's last wave, and brings its header into view. The list
 *  is windowed, so a header below the fold (above recent files, under favorites) is not in the
 *  document until the list scrolls to it; the arrows move the highlight, which the list follows,
 *  and the MCP header's Show all is one of its stops. */
async function settleCatalog(page: Page) {
  const header = palette(page).getByRole('columnheader', { name: MCP_SECTION, exact: true });
  await settleRows(page);
  await expect(async () => {
    if ((await header.count()) === 0) {
      await paletteSearch(page).press('ArrowDown');
    }
    await expect(header).toBeVisible({ timeout: 250 });
  }).toPass({ timeout: 30000, intervals: [0] });
}

async function removeServerFavorites(page: Page, token: string) {
  const favorites = await requestJson<Favorite[]>(page, { path: FAVORITES_PATH, token });
  for (const favorite of favorites) {
    if (favorite.itemType === 'mcp') {
      await requestJson(page, { path: favoritePath(favorite.itemId), token, method: 'DELETE' });
    }
  }
}

test.describe('composer pins', () => {
  test('a pinned chip turns its tool on for the next message, and the palette pin keeps or drops it @scenario:pinned-chip-toggles-tool', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await withDefaultPinnedTools(page, undefined);
    await openMockChat(page);

    const chip = toolChip(page, 'Memory');
    const toggle = chip.getByRole('button', { name: 'Memory', exact: true });
    await expect(chip).toHaveCount(0);

    await openPalette(page);
    await paletteSearch(page).fill('Memory');
    const row = palette(page).getByRole('button', { name: 'Memory', exact: true });
    const pin = palette(page).getByRole('button', { name: 'Pin Memory', exact: true });
    await row.hover();
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    /* A pin is a quick control, not a selection: the tool stays off. */
    await expect(row).toHaveAttribute('aria-pressed', 'false');
    await closePalette(page);

    /* The pin is stored: a reload keeps the chip, still off. */
    await openMockChat(page);
    await expect(toggle).toHaveAttribute('aria-pressed', 'false', { timeout: 20000 });

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const chat = page.waitForRequest(
      (request) => request.url().includes('/api/agents/chat') && request.method() === 'POST',
    );
    const response = await sendMessage(page, 'pinned tools reach the next message');
    expect(response.ok()).toBeTruthy();
    const body = (await chat).postDataJSON() as { ephemeralAgent?: { memory?: boolean } };
    expect(body.ephemeralAgent?.memory).toBe(true);
    /* The new chat takes its id once the reply lands; its tool state moves to that id then. */
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    /* Off again, the chip stays as a pinned shortcut. */
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(chip).toBeVisible();

    await openPalette(page);
    await paletteSearch(page).fill('Memory');
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await closePalette(page);
    await expect(chip).toHaveCount(0);

    await openMockChat(page);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await expect(chip).toHaveCount(0);
  });

  test.describe('from a desktop keyboard', () => {
    /* A touch layout adds a clear button to the search field, ahead of the row actions in the
       tab order; this journey is the hardware keyboard's. */
    test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

    test('the palette pin adds and removes a tool chip from the keyboard alone @scenario:palette-pin-toggles-from-keyboard', async ({
      page,
    }) => {
      test.setTimeout(90000);
      await withDefaultPinnedTools(page, undefined);
      await openMockChat(page);

      const chip = toolChip(page, 'File search');
      await expect(chip).toHaveCount(0);

      const messageInput = page.getByRole('textbox', { name: 'Message input' });
      await messageInput.focus();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: PALETTE_NAME, exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(paletteSearch(page)).toBeFocused();
      await settleCatalog(page);
      await expect(paletteSearch(page)).toBeFocused();
      await page.keyboard.type('File search');
      await expect(
        palette(page).getByRole('button', { name: 'File search', exact: true }),
      ).toBeVisible();
      await settleRows(page);

      /* The row's own actions follow the search field in the tab order, the pin first. */
      const pin = palette(page).getByRole('button', { name: 'Pin File search', exact: true });
      await page.keyboard.press('Tab');
      await expect(pin).toBeFocused();
      await expect(pin).toHaveAttribute('aria-pressed', 'false');
      await page.keyboard.press('Space');
      await expect(pin).toHaveAttribute('aria-pressed', 'true');
      await expect(chip).toBeVisible();
      await expect(chip.getByRole('button', { name: 'File search', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      await page.keyboard.press('Space');
      await expect(pin).toHaveAttribute('aria-pressed', 'false');
      await expect(chip).toHaveCount(0);

      await closePalette(page);
      await expect(messageInput).toBeFocused();
    });
  });

  test('the MCP header pin removes and restores the MCP Servers chip @scenario:palette-pin-restores-mcp-chip', async ({
    page,
  }) => {
    test.setTimeout(60000);
    await withDefaultPinnedTools(page, ['mcp']);
    await openMockChat(page);

    const chip = page.getByTestId(MCP_CHIP_TEST_ID);
    await expect(chip).toBeVisible({ timeout: 20000 });

    await openPalette(page);
    await settleCatalog(page);
    const pin = palette(page).getByRole('button', { name: MCP_PIN, exact: true });
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(chip).toHaveCount(0);
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await closePalette(page);
    await expect(chip).toBeVisible();

    await reseed(page, undefined);
    await openMockChat(page);
    await expect(chip).toBeVisible({ timeout: 20000 });
  });

  test('the MCP header keeps its pin while every server is a favorite @scenario:palette-pin-kept-with-every-server-starred', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await withDefaultPinnedTools(page, undefined);
    await openMockChat(page);
    const token = await getAccessToken(page);
    /* The worker's user may keep favorites from an interrupted run. */
    await removeServerFavorites(page, token);

    try {
      /* Starred through the same API the star writes: the star is not what is under test, and
         the list would scroll a starred row out of reach as it moved up. */
      const servers = await requestJson<Record<string, unknown>>(page, {
        path: SERVERS_PATH,
        token,
      });
      const names = Object.keys(servers);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        await requestJson(page, { path: favoritePath(name), token, method: 'PUT' });
      }
      await openMockChat(page);

      await openPalette(page);
      await expect(
        palette(page).getByRole('columnheader', { name: 'Favorites', exact: true }),
      ).toBeVisible({ timeout: 20000 });
      await settleCatalog(page);
      /* No server is left in the section itself; the header stays for its pin. */
      await expect(
        palette(page)
          .locator('[data-row-key^="mcp:"]')
          .filter({ has: page.getByRole('button', { name: 'Add to favorites', exact: true }) }),
      ).toHaveCount(0);
      const pin = palette(page).getByRole('button', { name: MCP_PIN, exact: true });
      await expect(pin).toHaveAttribute('aria-pressed', 'false');
      await pin.click();
      await expect(pin).toHaveAttribute('aria-pressed', 'true');
      await closePalette(page);
      await expect(page.getByTestId(MCP_CHIP_TEST_ID)).toBeVisible();
    } finally {
      await removeServerFavorites(page, token);
    }
  });
});
