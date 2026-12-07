import { expect, test } from '@playwright/test';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import type { TFile } from 'librechat-data-provider';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

const sampleFiles: TFile[] = [
  {
    file_id: 'ui-fix-file-1',
    filename: 'quarterly-report.pdf',
    filepath: '/files/quarterly-report.pdf',
    user: 'ui-fix-user',
    bytes: 126566,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'application/pdf',
    usage: 1,
    embedded: false,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-04T15:30:00.000Z',
  },
  {
    file_id: 'ui-fix-file-2',
    filename: 'meeting-notes.txt',
    filepath: '/files/meeting-notes.txt',
    user: 'ui-fix-user',
    bytes: 14200,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'text/plain',
    usage: 0,
    embedded: false,
    createdAt: '2026-12-03T09:00:00.000Z',
    updatedAt: '2026-12-03T09:00:00.000Z',
  },
];

async function mockFileLibrary(page: Page, records: TFile[]) {
  await page.route('**/api/files*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/files/trash') {
      return route.fulfill({ json: { files: [], nextCursor: null, total: 0 } });
    }
    if (url.pathname !== '/api/files') {
      return route.fallback();
    }
    if (url.searchParams.get('paged') !== 'true') {
      return route.fulfill({ json: records });
    }
    return route.fulfill({
      json: {
        files: records,
        nextCursor: null,
        total: records.length,
        facets: {
          sources: [...new Set(records.map((file) => file.source ?? null))],
          contexts: [...new Set(records.map((file) => file.context ?? null))],
        },
      },
    });
  });
}

async function openFileLibrary(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  return dialog;
}

test('model selector pill sizes to short labels and truncates long ones @scenario:selector-trigger-sizing', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const trigger = page.getByTestId('model-selector-button');
  await expect(trigger).toBeVisible({ timeout: 15000 });
  await expect(trigger).not.toHaveAttribute('aria-busy', 'true');

  const shortMetrics = await trigger.evaluate((el) => {
    const span = el.querySelector('span[dir="auto"]');
    if (span) {
      span.textContent = 'Lia';
    }
    const rect = el.getBoundingClientRect();
    const spanRect = span?.getBoundingClientRect();
    return {
      width: rect.width,
      trailingSpace: spanRect ? rect.right - spanRect.right : 0,
    };
  });

  expect(shortMetrics.width).toBeLessThan(100);
  expect(shortMetrics.trailingSpace).toBeLessThan(24);

  const longMetrics = await trigger.evaluate((el) => {
    const span = el.querySelector('span[dir="auto"]');
    if (span) {
      span.textContent = 'Extremely Long Custom Assistant Name That Should Truncate Cleanly';
    }
    const rect = el.getBoundingClientRect();
    return {
      width: rect.width,
      viewportWidth: window.innerWidth,
      overflows: span ? span.scrollWidth > span.clientWidth : false,
    };
  });

  const expectedMax =
    longMetrics.viewportWidth >= 640 ? 321 : Math.ceil(longMetrics.viewportWidth * 0.6) + 2;
  expect(longMetrics.width).toBeLessThanOrEqual(expectedMax);
  expect(longMetrics.overflows).toBe(true);
});

test('file library row menu keeps trigger highlight while open and aligns items left @scenario:file-library-row-menu', async ({
  page,
}) => {
  await mockFileLibrary(page, sampleFiles);
  const dialog = await openFileLibrary(page);
  await expect(dialog.getByText('quarterly-report.pdf')).toBeVisible({ timeout: 15000 });

  const trigger = dialog.getByRole('button', { name: 'Actions: quarterly-report.pdf' });
  const closedBg = await trigger.evaluate((el) => getComputedStyle(el).backgroundColor);
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await page.mouse.move(4, 4);

  // Wait for Button's transition-colors (150ms) to finish settling on touch viewports.
  await expect
    .poll(() => trigger.evaluate((el) => getComputedStyle(el).backgroundColor))
    .not.toBe(closedBg);

  const openMetrics = await trigger.evaluate((el) => {
    const menuId = el.getAttribute('aria-controls');
    const menu = menuId ? document.getElementById(menuId) : null;
    const items = menu ? [...menu.querySelectorAll('[role="menuitem"]')] : [];
    return {
      bg: getComputedStyle(el).backgroundColor,
      items: items.map((item) => {
        const icon = item.querySelector('svg');
        const ir = item.getBoundingClientRect();
        const iconRect = icon?.getBoundingClientRect();
        return {
          text: item.textContent?.trim(),
          justifyContent: getComputedStyle(item).justifyContent,
          fontWeight: getComputedStyle(item).fontWeight,
          iconOffset: iconRect ? Math.round(iconRect.left - ir.left) : null,
        };
      }),
    };
  });

  expect(openMetrics.bg).not.toBe(closedBg);
  expect(openMetrics.bg).not.toMatch(/rgba\(\d+,\s*\d+,\s*\d+,\s*0\)/);
  expect(openMetrics.items.length).toBeGreaterThanOrEqual(3);
  const firstOffset = openMetrics.items[0].iconOffset;
  expect(firstOffset).not.toBeNull();
  for (const item of openMetrics.items) {
    expect(['flex-start', 'flow-start', 'start', 'normal']).toContain(item.justifyContent);
    expect(item.fontWeight).toBe('400');
    expect(item.iconOffset!).toBeLessThanOrEqual(14);
    expect(Math.abs((item.iconOffset ?? 0) - (firstOffset ?? 0))).toBeLessThanOrEqual(1);
  }
});

test('file library empty Trash and Files states center cleanly with no top spacer gap @scenario:file-library-empty-states', async ({
  page,
}) => {
  await mockFileLibrary(page, []);
  const dialog = await openFileLibrary(page);
  const filesEmpty = dialog.locator('#my-files-list [data-empty-state]');
  await expect(filesEmpty).toBeVisible({ timeout: 15000 });

  const filesMetrics = await dialog.evaluate(() => {
    const list = document.querySelector('#my-files-list');
    const header = list?.querySelector('thead');
    const empty = list?.querySelector('[data-empty-state]');
    if (!list || !header || !empty) return null;
    const lr = list.getBoundingClientRect();
    const hr = header.getBoundingClientRect();
    const er = empty.getBoundingClientRect();
    const bodyCenterY = hr.bottom + (lr.bottom - hr.bottom) / 2;
    const emptyCenterY = er.top + er.height / 2;
    return {
      verticalOffset: Math.abs(emptyCenterY - bodyCenterY),
      horizontalOffset: Math.abs(er.left + er.width / 2 - (lr.left + lr.width / 2)),
    };
  });
  expect(filesMetrics).not.toBeNull();
  expect(filesMetrics!.verticalOffset).toBeLessThanOrEqual(6);
  expect(filesMetrics!.horizontalOffset).toBeLessThanOrEqual(4);

  // Toolbar controls (search input, Filters, Sort) share one border, radius, height, and opacity.
  const toolbarMetrics = await dialog.evaluate((dlg) => {
    const input = dlg.querySelector<HTMLElement>('#files-filter');
    const filters = [...dlg.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.getAttribute('aria-label')?.includes('Filter'),
    );
    const sort = [...dlg.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.getAttribute('aria-label') === 'Sort',
    );
    if (!input || !filters || !sort) return null;
    const read = (el: HTMLElement) => {
      const cs = getComputedStyle(el);
      return {
        borderColor: cs.borderColor,
        borderWidth: cs.borderWidth,
        borderRadius: cs.borderRadius,
        height: Math.round(el.getBoundingClientRect().height),
        opacity: cs.opacity,
      };
    };
    return { input: read(input), filters: read(filters), sort: read(sort) };
  });
  expect(toolbarMetrics).not.toBeNull();
  for (const control of [toolbarMetrics!.filters, toolbarMetrics!.sort]) {
    expect(control.borderColor).toBe(toolbarMetrics!.input.borderColor);
    expect(control.borderWidth).toBe(toolbarMetrics!.input.borderWidth);
    expect(control.borderRadius).toBe(toolbarMetrics!.input.borderRadius);
    expect(control.height).toBe(toolbarMetrics!.input.height);
    expect(control.opacity).toBe('1');
  }

  // Hovering the empty Files row must not paint a row hover background.
  const emptyFilesRow = dialog.locator('#my-files-list tbody tr').first();
  const emptyBgBefore = await emptyFilesRow.evaluate((el) => getComputedStyle(el).backgroundColor);
  const emptyBox = await emptyFilesRow.boundingBox();
  expect(emptyBox).not.toBeNull();
  await page.mouse.move(emptyBox!.x + emptyBox!.width / 2, emptyBox!.y + emptyBox!.height / 2);
  await page.waitForTimeout(200);
  const emptyBgHover = await emptyFilesRow.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(emptyBgHover).toBe(emptyBgBefore);

  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  await expect(dialog.getByText('Trash is empty.')).toBeVisible({ timeout: 15000 });

  const trashSection = dialog.locator('#my-files-trash-list');
  const trashBgBefore = await trashSection.evaluate((el) => getComputedStyle(el).backgroundColor);
  const trashBox = await trashSection.boundingBox();
  expect(trashBox).not.toBeNull();
  await page.mouse.move(trashBox!.x + trashBox!.width / 2, trashBox!.y + trashBox!.height / 2);
  await page.waitForTimeout(200);
  const trashBgHover = await trashSection.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(trashBgHover).toBe(trashBgBefore);

  const trashMetrics = await dialog.evaluate(() => {
    const tabs = document.querySelector('[role="radiogroup"]');
    const section = document.querySelector('#my-files-trash-list');
    const empty = section?.querySelector('[data-empty-state]');
    if (!tabs || !section || !empty) return null;
    const tr = tabs.getBoundingClientRect();
    const sr = section.getBoundingClientRect();
    const er = empty.getBoundingClientRect();
    return {
      gapBelowTabs: sr.top - tr.bottom,
      verticalOffset: Math.abs(er.top + er.height / 2 - (sr.top + sr.height / 2)),
      horizontalOffset: Math.abs(er.left + er.width / 2 - (sr.left + sr.width / 2)),
    };
  });
  expect(trashMetrics).not.toBeNull();
  expect(trashMetrics!.gapBelowTabs).toBeLessThanOrEqual(20);
  expect(trashMetrics!.verticalOffset).toBeLessThanOrEqual(6);
  expect(trashMetrics!.horizontalOffset).toBeLessThanOrEqual(4);
});

test('Use memory expanding toggle does not collapse and re-expand while clicked during a pending request @scenario:expanding-toggle-no-flicker', async ({
  page,
}) => {
  let pref = true;
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
  await page.route(/\/api\/roles\/[^/?]+$/, async (route) => {
    const response = await route.fetch();
    const role = await response.json();
    role.permissions = {
      ...role.permissions,
      MEMORIES: {
        ...(role.permissions?.MEMORIES ?? {}),
        USE: true,
        READ: true,
        CREATE: true,
        UPDATE: true,
        OPT_OUT: true,
      },
    };
    await route.fulfill({ response, json: role });
  });
  await page.route('**/api/memories/preferences', async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { memories?: boolean } | null;
      pref = Boolean(body?.memories);
      await new Promise((resolve) => setTimeout(resolve, 350));
      return route.fulfill({ json: { updated: true, preferences: { memories: pref } } });
    }
    return route.fallback();
  });
  await page.route('**/api/memories', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      json: { memories: [], totalTokens: 0, tokenLimit: 10000, usagePercentage: 0 },
    });
  });

  await page.goto('/workspace/memories', { timeout: 15000 });
  const toggle = page.getByRole('button', { name: 'Use memory', exact: true });
  await expect(toggle).toBeVisible({ timeout: 15000 });

  const fineHover = await page.evaluate(
    () => matchMedia('(pointer: fine) and (hover: hover)').matches,
  );
  if (fineHover) {
    await toggle.hover();
    await expect.poll(async () => (await toggle.boundingBox())?.width ?? 0).toBeGreaterThan(80);
    const expandedWidth = (await toggle.boundingBox())!.width;

    const patchDone = page.waitForResponse(
      (res) =>
        res.url().includes('/api/memories/preferences') && res.request().method() === 'PATCH',
    );
    await toggle.click();
    // Sample while PATCH is in flight: width and :hover must remain stable with no native disabled drop.
    await page.waitForTimeout(150);
    const midFlight = await toggle.evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      disabled: el.hasAttribute('disabled'),
      ariaDisabled: el.getAttribute('aria-disabled'),
      matchesHover: el.matches(':hover'),
    }));
    expect(midFlight.disabled).toBe(false);
    expect(midFlight.ariaDisabled).toBe('true');
    expect(midFlight.matchesHover).toBe(true);
    expect(midFlight.width).toBeGreaterThanOrEqual(expandedWidth - 2);
    await patchDone;
    await expect(toggle).not.toHaveAttribute('aria-disabled', 'true');
  } else {
    // On touch/coarse pointer, verify keyboard focus stays on the button through the pending request.
    await toggle.focus();
    await expect(toggle).toBeFocused();
    const patchDone = page.waitForResponse(
      (res) =>
        res.url().includes('/api/memories/preferences') && res.request().method() === 'PATCH',
    );
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await patchDone;
    await expect(toggle).toBeFocused();
  }
});
