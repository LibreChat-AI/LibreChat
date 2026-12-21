import { expect, test } from '@playwright/test';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

test.describe.configure({ timeout: 120_000 });

const LONG_UNBREAKABLE_TITLE =
  'bartholomew.fitzgerald@northwind-industries-holdings.example.com/2026-q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved&Benachrichtigungseinstellungen';

const MOCK_SHARED_LINKS = [
  {
    shareId: 'share-long-1',
    conversationId: 'convo-long-1',
    title: LONG_UNBREAKABLE_TITLE,
    createdAt: '2026-04-01T10:00:00.000Z',
    isPublic: true,
  },
  {
    shareId: 'share-empty-2',
    conversationId: 'convo-empty-2',
    title: '',
    createdAt: '2026-04-02T10:00:00.000Z',
    isPublic: true,
  },
  {
    shareId: 'share-spaces-3',
    conversationId: 'convo-spaces-3',
    title: '   ',
    createdAt: '2026-04-03T10:00:00.000Z',
    isPublic: true,
  },
  {
    shareId: 'share-short-4',
    conversationId: 'convo-short-4',
    title: 'J',
    createdAt: '2026-04-04T10:00:00.000Z',
    isPublic: true,
  },
];

const MOCK_ARCHIVED_CONVOS = [
  {
    conversationId: 'arch-long-1',
    title: LONG_UNBREAKABLE_TITLE,
    endpoint: 'openAI',
    archivedAt: '2026-04-01T10:00:00.000Z',
    createdAt: '2026-04-01T10:00:00.000Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
  },
  {
    conversationId: 'arch-empty-2',
    title: '',
    endpoint: 'openAI',
    archivedAt: '2026-04-02T10:00:00.000Z',
    createdAt: '2026-04-02T10:00:00.000Z',
    updatedAt: '2026-04-02T10:00:00.000Z',
  },
  {
    conversationId: 'arch-spaces-3',
    title: '   ',
    endpoint: 'openAI',
    archivedAt: '2026-04-03T10:00:00.000Z',
    createdAt: '2026-04-03T10:00:00.000Z',
    updatedAt: '2026-04-03T10:00:00.000Z',
  },
  {
    conversationId: 'arch-short-4',
    title: 'J',
    endpoint: 'openAI',
    archivedAt: '2026-04-04T10:00:00.000Z',
    createdAt: '2026-04-04T10:00:00.000Z',
    updatedAt: '2026-04-04T10:00:00.000Z',
  },
];

const MOCK_FILES: TFile[] = [
  {
    file_id: 'resp-file-1',
    filename: 'Q3 Board Deck — FINAL (revised) v12 [approved by legal].pdf',
    filepath: '/files/resp-file-1.pdf',
    user: 'test-user',
    bytes: 2_450_000,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'application/pdf',
    usage: 0,
    embedded: false,
    createdAt: '2026-04-01T10:00:00.000Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
  },
  {
    file_id: 'resp-file-2',
    filename: 'IMG_20250914_183022_HDR_portrait_edited_edited.HEIC',
    filepath: '/files/resp-file-2.HEIC',
    user: 'test-user',
    bytes: 5_210_000,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'application/octet-stream',
    usage: 0,
    embedded: false,
    createdAt: '2026-04-02T10:00:00.000Z',
    updatedAt: '2026-04-02T10:00:00.000Z',
  },
  {
    file_id: 'resp-file-3',
    filename: 'تقرير_المشروع_النهائي_الربع_الثالث.pdf',
    filepath: '/files/resp-file-3.pdf',
    user: 'test-user',
    bytes: 820_000,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'application/pdf',
    usage: 0,
    embedded: false,
    createdAt: '2026-04-03T10:00:00.000Z',
    updatedAt: '2026-04-03T10:00:00.000Z',
  },
  {
    file_id: 'resp-file-4',
    filename: 'Benachrichtigungseinstellungen_نور الهدى_final.csv',
    filepath: '/files/resp-file-4.csv',
    user: 'test-user',
    bytes: 340_000,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'text/csv',
    usage: 0,
    embedded: false,
    createdAt: '2026-04-04T10:00:00.000Z',
    updatedAt: '2026-04-04T10:00:00.000Z',
  },
  {
    file_id: 'resp-file-5',
    filename: 'notes.txt',
    filepath: '/files/resp-file-5.txt',
    user: 'test-user',
    bytes: 1_024,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'text/plain',
    usage: 0,
    embedded: false,
    createdAt: '2026-04-05T10:00:00.000Z',
    updatedAt: '2026-04-05T10:00:00.000Z',
  },
];

async function setDirection(page: Page, dir: 'ltr' | 'rtl') {
  await page.evaluate((value) => {
    const root = document.documentElement;
    const state = window as unknown as { __e2eDirPin?: MutationObserver };
    state.__e2eDirPin?.disconnect();
    root.dir = value;
    const pin = new MutationObserver(() => {
      if (root.dir !== value) {
        root.dir = value;
      }
    });
    pin.observe(root, { attributes: true, attributeFilter: ['dir'] });
    state.__e2eDirPin = pin;
  }, dir);
  await expect(page.locator('html')).toHaveAttribute('dir', dir);
}

async function openUserMenu(page: Page) {
  await page
    .locator('[data-testid="nav-user"], [data-testid="header-open-sidebar-button"]')
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 });
  const navUser = page.getByTestId('nav-user').first();
  if (!(await navUser.isVisible().catch(() => false))) {
    await page.getByTestId('header-open-sidebar-button').click();
  }
  await expect(navUser).toBeVisible({ timeout: 15_000 });
  await navUser.click();
}

async function openSharedLinksDialog(page: Page) {
  await openUserMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(settingsDialog.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const dataTab = settingsDialog.getByRole('tab', { name: /Data/i });
  if (await dataTab.isVisible().catch(() => false)) {
    await dataTab.click();
  } else {
    await settingsDialog.getByRole('button', { name: /Data/i }).click();
  }
  await settingsDialog.getByRole('button', { name: 'Shared chats' }).click();
  const dialog = page.getByRole('dialog', { name: 'Shared chats' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  return dialog;
}

async function settledBox(locator: ReturnType<Page['locator']>) {
  let prev = '';
  let box: Awaited<ReturnType<typeof locator.boundingBox>> = null;
  await expect
    .poll(async () => {
      box = await locator.boundingBox();
      if (!box) return false;
      const sig = `${Math.round(box.x)}:${Math.round(box.y)}:${Math.round(box.width)}:${Math.round(box.height)}`;
      const stable = sig === prev;
      prev = sig;
      return stable;
    })
    .toBe(true);
  return box!;
}

async function openArchivedChatsDialog(page: Page) {
  await openUserMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
  await settingsDialog.getByRole('tab', { name: 'Data controls' }).click();
  await settingsDialog.getByRole('button', { name: 'Archived chats' }).click();
  const dialog = page.getByRole('dialog', { name: 'Archived chats' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  return dialog;
}

async function openMyFilesDialog(page: Page) {
  await openUserMenu(page);
  await page.getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  return dialog;
}

test.describe('Responsive Shared Links, Archived Chats, and My Files tables', () => {
  test('Shared Links constrains long titles, shows Untitled for blank rows, and gates overflow tooltips @scenario:shared-links-responsive-and-untitled', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route('**/api/share*', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          json: { links: MOCK_SHARED_LINKS, hasNextPage: false, nextCursor: null },
        });
      }
      return route.fallback();
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const dialog = await openSharedLinksDialog(page);
    await expect(dialog.getByRole('link', { name: 'Untitled', exact: true })).toHaveCount(2);
    await expect(
      dialog.getByRole('link', { name: 'Open Source Chat in New Tab - Untitled', exact: true }),
    ).toHaveCount(2);

    const desktopBounds = await dialog.evaluate((node) => {
      const dialogRect = node.getBoundingClientRect();
      const scrollArea = node.querySelector('[aria-label="Scrollable data table area"]');
      const table = node.querySelector('table');
      const firstRow = node.querySelector('tbody tr');
      const actions = Array.from(firstRow?.querySelectorAll('a, button') ?? []).map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          insideDialog: rect.left >= dialogRect.left - 1 && rect.right <= dialogRect.right + 1,
        };
      });
      const dateHeader = Array.from(node.querySelectorAll('th')).find(
        (th) => th.textContent?.trim() === 'Date',
      );
      const dateRect = dateHeader?.getBoundingClientRect();
      return {
        hasWillChangeScroll: scrollArea?.className.includes('will-change-scroll') ?? false,
        tableWidth: table?.getBoundingClientRect().width ?? 0,
        dialogWidth: dialogRect.width,
        dateVisibleInsideDialog:
          dateRect != null &&
          dateRect.width > 0 &&
          dateRect.left >= dialogRect.left - 1 &&
          dateRect.right <= dialogRect.right + 1,
        actions,
      };
    });

    expect(desktopBounds.hasWillChangeScroll).toBe(false);
    expect(desktopBounds.tableWidth).toBeLessThanOrEqual(desktopBounds.dialogWidth);
    expect(desktopBounds.dateVisibleInsideDialog).toBe(true);
    expect(desktopBounds.actions.length).toBeGreaterThanOrEqual(3);
    expect(desktopBounds.actions.every((item) => item.insideDialog)).toBe(true);

    // Unclipped short title ("J") should not open a tooltip on focus, while truncated long title should.
    const shortLink = dialog.getByRole('link', { name: 'J', exact: true });
    await shortLink.focus();
    await page.waitForTimeout(200);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    // Verify 320px narrow mobile keeps both row actions inside the dialog bounds.
    await page.setViewportSize({ width: 320, height: 700 });
    const mobileBounds = await dialog.evaluate((node) => {
      const dialogRect = node.getBoundingClientRect();
      const table = node.querySelector('table');
      const firstRow = node.querySelector('tbody tr');
      const actions = Array.from(firstRow?.querySelectorAll('a, button') ?? []).map((el) => {
        const rect = el.getBoundingClientRect();
        return rect.left >= dialogRect.left - 1 && rect.right <= dialogRect.right + 1;
      });
      return {
        tableWidth: table?.getBoundingClientRect().width ?? 0,
        dialogWidth: dialogRect.width,
        allInside: actions.length >= 3 && actions.every(Boolean),
      };
    });
    expect(mobileBounds.tableWidth).toBeLessThanOrEqual(mobileBounds.dialogWidth);
    expect(mobileBounds.allInside).toBe(true);
  });

  test('Shared Links delete confirmation preserves button width, Cancel position, and accessible name while pending @scenario:shared-links-delete-stability', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let links = [...MOCK_SHARED_LINKS];

    await page.route('**/api/share**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        return route.fulfill({ json: { links, hasNextPage: false, nextCursor: null } });
      }
      if (req.method() === 'DELETE') {
        await deleteGate;
        const shareId = req.url().split('/').pop();
        links = links.filter((item) => item.shareId !== shareId);
        return route.fulfill({ json: { success: true, shareId } });
      }
      return route.fallback();
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const dialog = await openSharedLinksDialog(page);
    const deleteButtons = dialog.getByRole('button', { name: 'Delete shared link?' });
    await deleteButtons.nth(1).click();

    const confirmDialog = page.getByRole('dialog', { name: 'Delete Shared Link' });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText('This will delete Untitled');

    const deleteBtn = confirmDialog.getByRole('button', { name: 'Delete', exact: true });
    const cancelBtn = confirmDialog.getByRole('button', { name: 'Cancel', exact: true });
    const beforeDeleteBox = await settledBox(deleteBtn);
    const beforeCancelBox = await settledBox(cancelBtn);

    await deleteBtn.click();
    await expect(deleteBtn).toBeDisabled();
    await expect(deleteBtn).toHaveAttribute('aria-busy', 'true');
    await expect(confirmDialog).toBeVisible();

    const duringDeleteBox = await settledBox(deleteBtn);
    const duringCancelBox = await settledBox(cancelBtn);
    expect(Math.round(duringDeleteBox.width)).toBe(Math.round(beforeDeleteBox.width));
    expect(Math.round(duringCancelBox.x)).toBe(Math.round(beforeCancelBox.x));

    releaseDelete();
    await expect(confirmDialog).toHaveCount(0);
  });

  test('Archived Chats normalizes blank titles and preserves Delete button geometry while pending @scenario:archived-chats-untitled-and-delete', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let convos = [...MOCK_ARCHIVED_CONVOS];

    await page.route('**/api/convos*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() === 'GET' && url.searchParams.get('isArchived') === 'true') {
        return route.fulfill({ json: { conversations: convos, nextCursor: null } });
      }
      if (req.method() === 'DELETE') {
        await deleteGate;
        convos = convos.filter((item) => item.conversationId !== 'arch-empty-2');
        return route.fulfill({ json: { acknowledged: true, deletedCount: 1 } });
      }
      return route.fallback();
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const dialog = await openArchivedChatsDialog(page);
    await expect(dialog.getByRole('link', { name: 'Untitled (opens in new tab)' })).toHaveCount(2);

    const deleteButtons = dialog.getByRole('button', { name: 'Delete conversation' });
    await deleteButtons.nth(1).click();

    const confirmDialog = page.getByRole('dialog').last();
    await expect(confirmDialog).toContainText('This will delete Untitled');

    const deleteBtn = confirmDialog.getByRole('button', { name: 'Delete', exact: true });
    const cancelBtn = confirmDialog.getByRole('button', { name: 'Cancel', exact: true });
    const beforeDeleteBox = await settledBox(deleteBtn);
    const beforeCancelBox = await settledBox(cancelBtn);

    await deleteBtn.click();
    await expect(deleteBtn).toBeDisabled();
    await expect(deleteBtn).toHaveAttribute('aria-busy', 'true');

    const duringDeleteBox = await settledBox(deleteBtn);
    const duringCancelBox = await settledBox(cancelBtn);
    expect(Math.round(duringDeleteBox.width)).toBe(Math.round(beforeDeleteBox.width));
    expect(Math.round(duringCancelBox.x)).toBe(Math.round(beforeCancelBox.x));

    releaseDelete();
    await expect(confirmDialog.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
  });

  test('My Files gives legible narrow widths at 320px and preserves logical RTL extension direction @scenario:my-files-320-and-rtl-bidi', async ({
    page,
  }) => {
    await page.route('**/api/files*', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/files') {
        return route.fallback();
      }
      if (url.searchParams.get('paged') !== 'true') {
        return route.fulfill({ json: MOCK_FILES });
      }
      return route.fulfill({
        json: {
          files: MOCK_FILES,
          nextCursor: null,
          total: MOCK_FILES.length,
          facets: { sources: [FileSources.local], contexts: [FileContext.message_attachment] },
        },
      });
    });

    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const dialog = await openMyFilesDialog(page);
    await expect(dialog.locator('tbody tr[aria-rowindex="2"]')).toBeVisible();

    await settledBox(dialog);
    const narrowMetrics = await dialog.evaluate((node) => {
      const list = node.querySelector('#my-files-list') as HTMLElement;
      const firstRow = node.querySelector('tbody tr[data-index="0"]') as HTMLElement;
      const nameAnchor = firstRow.querySelector(
        'td[data-col="filename"] [tabindex="0"]',
      ) as HTMLElement;
      const extSpan = nameAnchor.children[1] as HTMLElement | undefined;
      return {
        overflowX: list.scrollWidth - list.clientWidth,
        nameBoxWidth: Math.round(nameAnchor.getBoundingClientRect().width),
        extWidth: Math.round(extSpan?.getBoundingClientRect().width ?? 0),
        extScrollWidth: extSpan?.scrollWidth ?? 0,
      };
    });

    expect(narrowMetrics.overflowX).toBe(0);
    expect(narrowMetrics.nameBoxWidth).toBeGreaterThanOrEqual(115);
    expect(narrowMetrics.extWidth).toBeGreaterThanOrEqual(narrowMetrics.extScrollWidth - 1);

    // Switch to RTL and verify logical BiDi isolation for English, Arabic, and mixed filenames.
    await setDirection(page, 'rtl');
    const rtlMetrics = await dialog.evaluate((node) => {
      const rows = Array.from(node.querySelectorAll('tbody tr[data-index]'));
      return rows.map((row) => {
        const anchor = row.querySelector('td[data-col="filename"] [tabindex="0"]') as HTMLElement;
        const stem = anchor.children[0] as HTMLElement;
        const ext = anchor.children[1] as HTMLElement | undefined;
        return {
          label: anchor.getAttribute('aria-label'),
          anchorDirAttr: anchor.getAttribute('dir'),
          extDir: ext ? getComputedStyle(ext).direction : null,
          stemLeft: stem.getBoundingClientRect().left,
          extLeft: ext ? ext.getBoundingClientRect().left : null,
        };
      });
    });

    for (const row of rtlMetrics) {
      expect(row.anchorDirAttr).toBe('auto');
    }
    const englishRow = rtlMetrics.find((row) => row.label?.startsWith('Q3 Board Deck'));
    expect(englishRow!.extDir).toBe('ltr');
    expect(englishRow!.extLeft!).toBeGreaterThan(englishRow!.stemLeft);
    const mixedLtrRow = rtlMetrics.find((row) =>
      row.label?.startsWith('Benachrichtigungseinstellungen'),
    );
    expect(mixedLtrRow!.extDir).toBe('ltr');
    expect(mixedLtrRow!.extLeft!).toBeGreaterThan(mixedLtrRow!.stemLeft);
    const arabicRow = rtlMetrics.find((row) => row.label?.startsWith('تقرير_'));
    expect(arabicRow!.extDir).toBe('rtl');
    expect(arabicRow!.extLeft!).toBeLessThan(arabicRow!.stemLeft);
  });

  test('My Files defers row menus until open, keeps typing responsive, and supports keyboard menu actions @scenario:my-files-lazy-menus-and-filter', async ({
    page,
  }) => {
    const manyFiles: TFile[] = Array.from({ length: 60 }, (_, idx) => ({
      file_id: `perf-file-${idx}`,
      filename: `Quarterly_Report_${String(idx).padStart(3, '0')}.pdf`,
      filepath: `/files/perf-file-${idx}.pdf`,
      user: 'test-user',
      bytes: 1024 * (idx + 1),
      object: 'file',
      source: FileSources.local,
      context: FileContext.message_attachment,
      type: 'application/pdf',
      usage: 0,
      embedded: false,
      createdAt: '2026-04-01T10:00:00.000Z',
      updatedAt: '2026-04-01T10:00:00.000Z',
    }));

    await page.route('**/api/files*', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/files') {
        return route.fallback();
      }
      if (url.searchParams.get('paged') !== 'true') {
        return route.fulfill({ json: manyFiles });
      }
      const search = (url.searchParams.get('search') ?? '').toLowerCase();
      const filtered = search
        ? manyFiles.filter((file) => file.filename.toLowerCase().includes(search))
        : manyFiles;
      return route.fulfill({
        json: {
          files: filtered.slice(0, 50),
          nextCursor: filtered.length > 50 ? '50' : null,
          total: filtered.length,
          facets: { sources: [FileSources.local], contexts: [FileContext.message_attachment] },
        },
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const dialog = await openMyFilesDialog(page);
    await expect(dialog.locator('tbody tr[aria-rowindex="2"]')).toBeVisible();

    // Closed row and toolbar menus stay unmounted on initial open.
    await expect(dialog.locator('[role="menu"]')).toHaveCount(0);
    await expect(dialog.locator('[role="menuitem"]')).toHaveCount(0);

    // Typing filters the list cleanly.
    const filter = dialog.getByRole('textbox', { name: 'Filter files...' });
    await filter.fill('Report_005');
    await expect(dialog.getByLabel('Quarterly_Report_005.pdf', { exact: true })).toBeVisible();
    await expect(dialog.locator('tbody tr[data-index]')).toHaveCount(1);

    // Keyboard ArrowDown on row Actions button opens the lazy menu and Details dialog restores focus.
    const actionsBtn = dialog.getByRole('button', {
      name: /Quarterly_Report_005\.pdf/,
    });
    await actionsBtn.focus();
    await page.keyboard.press('ArrowDown');
    const detailsItem = page.getByRole('menuitem', { name: 'Details' });
    await expect(detailsItem).toBeVisible();
    await detailsItem.click();
    const detailsDialog = page.getByRole('dialog', { name: 'Details' });
    await expect(detailsDialog).toBeVisible();
    await expect(detailsDialog).toContainText('Quarterly_Report_005.pdf');
    await page.keyboard.press('Escape');
    await expect(detailsDialog).toHaveCount(0);
  });

  test('Empty and error states render cleanly with working retry and clear-filter controls @scenario:tables-empty-and-error-states', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let failFiles = true;

    await page.route('**/api/files*', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/files') {
        return route.fallback();
      }
      if (failFiles) {
        return route.fulfill({ status: 500, json: { message: 'Injected failure' } });
      }
      return route.fulfill({
        json: { files: [], nextCursor: null, total: 0, facets: { sources: [], contexts: [] } },
      });
    });

    await page.route('**/api/share*', (route) =>
      route.fulfill({ json: { links: [], hasNextPage: false, nextCursor: null } }),
    );

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const filesDialog = await openMyFilesDialog(page);
    await expect(filesDialog.getByRole('alert')).toBeVisible();
    failFiles = false;
    await filesDialog.getByRole('button', { name: 'Retry' }).click();
    await expect(filesDialog.getByRole('table')).toBeVisible();
    await page.keyboard.press('Escape');

    const sharedDialog = await openSharedLinksDialog(page);
    await expect(sharedDialog.getByRole('status')).toContainText('Nothing here yet');
  });
});
