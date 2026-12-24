import { expect, test } from '@playwright/test';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { Page } from '@playwright/test';

/**
 * The File library table renders only the rows near its scroll position. With a list
 * far longer than the dialog, scrolling has to keep mounting rows down to the
 * last file, and each mounted row has to report its place in the whole list.
 * The account menu sits behind the mobile drawer on a phone-width viewport, so
 * this scenario uses a desktop viewport.
 */
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1280, height: 800 } });

const FILE_COUNT = 200;

const files: TFile[] = Array.from({ length: FILE_COUNT }, (_, index) => ({
  file_id: `virtual-file-${index}`,
  filename: `Virtual fixture ${String(index).padStart(3, '0')}.txt`,
  filepath:
    index === 2
      ? '/api/files/code/download/session-2/file-2?execution_profile=stateful'
      : `/files/virtual-file-${index}.txt`,
  user: 'virtual-files-user',
  bytes: 100,
  object: 'file',
  source:
    [FileSources.azure, FileSources.local, FileSources.execute_code][index] ?? FileSources.local,
  context: FileContext.message_attachment,
  type: 'text/plain',
  usage: 0,
  embedded: false,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
}));

function fulfillFilesRoute(route: Parameters<Parameters<Page['route']>[1]>[0], records: TFile[]) {
  const url = new URL(route.request().url());
  if (url.pathname !== '/api/files') {
    return route.fallback();
  }
  if (url.searchParams.get('paged') !== 'true') {
    return route.fulfill({ json: records });
  }

  const search = url.searchParams.get('search')?.toLowerCase() ?? '';
  const source = url.searchParams.get('source') ?? '';
  const context = url.searchParams.get('context') ?? '';
  const sortBy = url.searchParams.get('sortBy') ?? 'updatedAt';
  const sortOrder = url.searchParams.get('sortOrder') ?? 'desc';
  const limit = Number(url.searchParams.get('limit') ?? '50');
  const cursor = url.searchParams.get('cursor');
  const offset = cursor ? Number(cursor) : 0;

  const knownSources = new Set<string>(Object.values(FileSources));
  const knownContexts = new Set<string>(
    Object.values(FileContext).filter((value) => value !== FileContext.unknown),
  );

  let filtered = records.filter((file) => {
    if (search) {
      const hay = `${file.filename ?? ''} ${file.originalName ?? ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    if (source) {
      if (source === 'unknown') {
        if (file.source && knownSources.has(file.source)) return false;
      } else if (file.source !== source) {
        return false;
      }
    }
    if (context) {
      if (context === FileContext.unknown) {
        if (file.context && file.context !== FileContext.unknown && knownContexts.has(file.context))
          return false;
      } else if (file.context !== context) {
        return false;
      }
    }
    return true;
  });

  const effectiveName = (file: TFile) => {
    if (file.originalName?.trim()) return file.originalName;
    const prefix = `${file.file_id}-`;
    if (
      file.context === FileContext.image_generation &&
      file.file_id &&
      file.filename?.startsWith(prefix) &&
      file.filename.length > prefix.length
    ) {
      return file.filename.slice(prefix.length);
    }
    return file.filename ?? '';
  };

  const dir = sortOrder === 'asc' ? 1 : -1;
  filtered = [...filtered].sort((a, b) => {
    if (sortBy === 'filename') {
      return effectiveName(a).localeCompare(effectiveName(b)) * dir;
    }
    if (sortBy === 'bytes') {
      return ((a.bytes ?? 0) - (b.bytes ?? 0)) * dir;
    }
    const ta = new Date(a.updatedAt ?? 0).getTime();
    const tb = new Date(b.updatedAt ?? 0).getTime();
    return (ta - tb) * dir;
  });

  const slice = filtered.slice(offset, offset + limit);
  const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
  return route.fulfill({
    json: {
      files: slice,
      nextCursor,
      ...(offset === 0
        ? {
            total: filtered.length,
            facets: {
              sources: [...new Set(records.map((f) => f.source ?? null))],
              contexts: [...new Set(records.map((f) => f.context ?? null))],
            },
          }
        : {}),
    },
  });
}

async function openMyFiles(page: Page, records = files) {
  await page.route('**/api/files*', (route) => fulfillFilesRoute(route, records));
  await page.goto('/c/new', { timeout: 15000 });
  await page.getByTestId('nav-user').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  const table = dialog.getByRole('table');
  await expect(table.locator('tbody tr[aria-rowindex="2"]')).toBeVisible();
  return { dialog, table };
}

async function mockTrash(page: Page) {
  const trashed = new Set<string>();
  const removed = new Set<string>();
  const requests: string[][] = [];
  await page.route('**/api/files*', (route) =>
    fulfillFilesRoute(
      route,
      files.filter((file) => !trashed.has(file.file_id) && !removed.has(file.file_id)),
    ),
  );
  await page.route('**/api/files/trash*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/files/trash') return route.fallback();
    if (route.request().method() === 'GET') {
      return route.fulfill({
        json: {
          nextCursor: null,
          files: files
            .filter((file) => trashed.has(file.file_id))
            .map((file) => ({
              ...file,
              trashedAt: new Date().toISOString(),
              purgeAfter: new Date(Date.now() + 30 * 86400000).toISOString(),
            })),
        },
      });
    }
    const ids: string[] = route.request().postDataJSON().fileIds;
    requests.push(ids);
    ids.forEach((id) => trashed.add(id));
    await route.fulfill({ json: { changed: ids, failed: [] } });
  });
  await page.route('**/api/files/trash/actions/restore', async (route) => {
    const ids: string[] = route.request().postDataJSON().fileIds;
    ids.forEach((id) => trashed.delete(id));
    await route.fulfill({ json: { changed: ids, failed: [] } });
  });
  await page.route('**/api/files/trash/virtual-file-*', async (route) => {
    const id = route.request().url().split('/').pop()!;
    trashed.delete(id);
    removed.add(id);
    await route.fulfill({ status: 204 });
  });
  return requests;
}

/** Wheels over the table until the last row enters the viewport, as a user scrolling down would. */
async function scrollToLastRow(page: Page, table: ReturnType<Page['getByRole']>) {
  const lastRow = table.locator(`tbody tr[aria-rowindex="${FILE_COUNT + 1}"]`);
  await table.hover();
  // Overscan mounts rows before they enter the visible scroll region.
  await expect(async () => {
    await page.mouse.wheel(0, 1200);
    await expect(lastRow).toBeInViewport({ timeout: 200 });
  }).toPass({ intervals: [50], timeout: 15_000 });
  return lastRow;
}

test.describe('my files virtual table', () => {
  test('scrolling the files table reaches the last file @scenario:my-files-scroll-reaches-last-file', async ({
    page,
  }) => {
    const { table } = await openMyFiles(page);
    const mounted = await table.locator('tbody tr[aria-rowindex]').count();
    expect(mounted).toBeLessThan(FILE_COUNT);

    const lastRow = await scrollToLastRow(page, table);
    await expect(lastRow).toBeInViewport();
    await expect(lastRow).toContainText('Virtual fixture');
  });

  test('a mounted file row reports its position in the whole list @scenario:my-files-rows-report-position', async ({
    page,
  }) => {
    const { table } = await openMyFiles(page);
    await expect(table).toHaveAttribute('aria-rowcount', String(FILE_COUNT + 1));
    await expect(table.locator('thead tr')).toHaveAttribute('aria-rowindex', '1');

    const lastRow = await scrollToLastRow(page, table);
    await expect(lastRow).toBeInViewport();
    /* The spacer rows that stand in for unmounted files stay out of the tree. */
    const spacers = table.locator('tbody tr:not([aria-rowindex])');
    for (const spacer of await spacers.all()) {
      await expect(spacer).toHaveAttribute('aria-hidden', 'true');
    }
  });
});

test('confirming deletes only the selected file after cancel @scenario:my-files-delete-confirm', async ({
  page,
}) => {
  const { dialog, table } = await openMyFiles(page);
  const requests = await mockTrash(page);
  const row = table.getByRole('row').filter({ hasText: files[1].filename });
  await row.getByRole('checkbox').click();
  const trigger = dialog.getByRole('button', { name: 'Delete', exact: true });
  await trigger.click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toContainText(files[1].filename);
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  expect(requests).toEqual([]);
  await trigger.click();
  await confirmation.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(requests).toEqual([[files[1].file_id]]);
});

test('filters and sorts files without scrolling the surrounding dialog @scenario:my-files-layout', async ({
  page,
}) => {
  const { dialog, table } = await openMyFiles(
    page,
    files.map((file, index) => (index === 3 ? { ...file, source: undefined } : file)),
  );
  const search = dialog.locator('#files-filter');
  await expect(search).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Stored in' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Used for' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Stored in' })).toHaveCount(0);
  await page.getByRole('menuitemcheckbox', { name: 'Unknown', exact: true }).click();
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table.getByRole('row').last()).toContainText(files[3].filename);
  await dialog.getByRole('button', { name: 'Filters active: 1' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Azure', exact: true }).click();
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table.getByRole('row').last()).toContainText(files[0].filename);
  await dialog.getByRole('button', { name: 'Filters active: 1' }).click();
  await page.getByRole('menuitem', { name: 'Clear filters' }).click();
  await dialog.getByRole('button', { name: 'Sort', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Z to A' }).click();
  await expect(table.locator('tbody tr[aria-rowindex="2"]')).toContainText(
    files[FILE_COUNT - 1].filename,
  );
  await search.fill('missing-name');
  await expect(table).toContainText('No results.');
  await search.clear();
  const desktop = await dialog.boundingBox();
  expect(desktop!.width).toBeCloseTo(1024, 0);
  expect(desktop!.height).toBeCloseTo(800 * 0.84, 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(table.getByRole('columnheader', { name: 'Size' })).toHaveCount(0);
  await expect(table.locator('tbody tr[aria-rowindex="2"]')).toContainText('100 B');
  const filters = dialog.getByRole('button', { name: 'Filters', exact: true });
  const sort = dialog.getByRole('button', { name: 'Sort', exact: true });
  await expect(filters.getByText('Filters')).toBeHidden();
  await expect(sort.getByText('Sort')).toBeHidden();
  const field = await search.boundingBox();
  const filter = await filters.boundingBox();
  const order = await sort.boundingBox();
  expect(filter!.x - (field!.x + field!.width)).toBeCloseTo(8, 0);
  expect(filter!.y + filter!.height / 2).toBeCloseTo(field!.y + field!.height / 2, 0);
  expect(order!.y).toBeCloseTo(filter!.y, 0);
  await table.locator('tbody tr[aria-rowindex="2"]').getByRole('checkbox').click();
  await expect(dialog.getByRole('button', { name: 'Delete', exact: true })).toBeInViewport();
  await expect(search).toBeInViewport();
  await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
  const scrollers = await dialog.evaluate(
    (node) =>
      [node, ...node.querySelectorAll('*')].filter(
        (el) =>
          el.scrollHeight > el.clientHeight &&
          /^(auto|scroll)$/.test(getComputedStyle(el).overflowY),
      ).length,
  );
  expect(scrollers).toBe(1);

  const list = dialog.locator('#my-files-list');
  await list.evaluate((el) => {
    el.scrollTop = 180;
  });
  const headerMetrics = await dialog.evaluate((node) => {
    const region = node.querySelector('#my-files-list')!;
    const regionRect = region.getBoundingClientRect();
    const regionStyle = getComputedStyle(region);
    const thead = region.querySelector('thead')!;
    const th = thead.querySelector('th')!;
    const backdrop = node.querySelector('[data-testid="files-table-header-backdrop"]')!;
    return {
      thPosition: getComputedStyle(th).position,
      thTopGap: Math.abs(
        th.getBoundingClientRect().top - (regionRect.top + parseFloat(regionStyle.borderTopWidth)),
      ),
      backdropWidthGap: Math.abs(
        backdrop.getBoundingClientRect().width -
          (regionRect.width -
            parseFloat(regionStyle.borderLeftWidth) -
            parseFloat(regionStyle.borderRightWidth)),
      ),
      backdropHeightGap: Math.abs(
        backdrop.getBoundingClientRect().height - thead.getBoundingClientRect().height,
      ),
    };
  });
  expect(headerMetrics.thPosition).toBe('sticky');
  expect(headerMetrics.thTopGap).toBeLessThanOrEqual(1);
  expect(headerMetrics.backdropWidthGap).toBeLessThanOrEqual(1);
  expect(headerMetrics.backdropHeightGap).toBeLessThanOrEqual(1);
});

test('row actions use the selected file for details, preview, download and confirmation @scenario:my-files-row-actions', async ({
  page,
}) => {
  const file = files[1];
  const { dialog } = await openMyFiles(page);
  await page.route('**/api/files/download/*/' + file.file_id, (route) =>
    route.fulfill({ contentType: 'text/plain', body: 'Preview fixture content' }),
  );
  const trigger = (filename: string) =>
    dialog.getByRole('button', { name: 'Actions: ' + filename, exact: true });
  const action = (label: string) => page.getByRole('menuitem', { name: label, exact: true });
  await trigger(file.filename).click();
  await action('Details').click();
  const details = page.getByRole('dialog', { name: 'Details' });
  await expect(details).toContainText(file.filename);
  await expect(details).toContainText('LibreChat server');
  await expect(details).toContainText('Attachment');
  await details.press('Escape');
  await action('Preview').click();
  const preview = page.getByRole('dialog').last();
  await expect(preview).toContainText('Preview fixture content');
  await preview.press('Escape');
  const download = page.waitForEvent('download');
  await action('Download').click();
  expect((await download).suggestedFilename()).toBe(file.filename);
  await trigger(file.filename).click();
  await action('Delete').click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toContainText(file.filename);
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(action('Delete')).toBeFocused();
  await trigger(file.filename).click();
  await expect(trigger(file.filename)).toHaveAttribute('aria-expanded', 'false');
  await expect(action('Details')).toBeHidden();
  const first = trigger(files[0].filename);
  expect((await first.boundingBox())?.x).toBe((await trigger(file.filename).boundingBox())?.x);
  await first.click();
  await expect(action('Details')).toBeVisible();
  await expect(action('Download')).toHaveCount(0);
  await first.click();
  await expect(first).toHaveAttribute('aria-expanded', 'false');
  await expect(action('Details')).toBeHidden();
  const output = files[2];
  await page.route('**' + output.filepath, (route) => route.fulfill({ body: 'code output' }));
  await trigger(output.filename).click();
  await expect(action('Preview')).toHaveCount(0);
  const outputDownload = page.waitForEvent('download');
  await action('Download').click();
  expect((await outputDownload).suggestedFilename()).toBe(output.filename);
});

test('selection crossfades without moving the file list or retaining hidden controls @scenario:my-files-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { dialog, table } = await openMyFiles(page);
  const list = dialog.getByRole('region', { name: 'File library' });
  await list.evaluate((node) => {
    node.scrollTop = 1800;
  });
  const target = table.getByRole('row').filter({ hasText: files[36].filename });
  const checkbox = target.getByRole('checkbox');
  await checkbox.scrollIntoViewIfNeeded();
  await checkbox.focus();
  const before = await list.evaluate((node) => ({
    top: node.getBoundingClientRect().top,
    scroll: node.scrollTop,
  }));
  await checkbox.press('Space');
  await expect(checkbox).toBeChecked();
  const clear = dialog.getByRole('button', { name: 'Clear', exact: true });
  await expect(clear).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Sort', exact: true })).toHaveCount(0);
  expect(await list.evaluate((node) => node.getBoundingClientRect().top)).toBe(before.top);
  await dialog.evaluate((node) => node.style.setProperty('--theme-motion-fast', '80ms'));
  expect(await target.evaluate((node) => getComputedStyle(node).transitionDuration)).toBe('0.08s');
  expect(
    await clear.evaluate((node) => getComputedStyle(node.parentElement!).transitionDuration),
  ).toBe('0.08s');
  await checkbox.press('Space');
  await checkbox.press('Space');
  await expect(checkbox).toBeChecked();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(
    await clear.evaluate((node) => getComputedStyle(node.parentElement!).transitionProperty),
  ).toBe('none');
  expect(await target.evaluate((node) => getComputedStyle(node).transitionProperty)).toBe('none');
  await mockTrash(page);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
  await expect(target).toHaveCount(0);
  await expect(list).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Sort', exact: true })).toBeVisible();
  expect(Math.abs((await list.evaluate((node) => node.scrollTop)) - before.scroll)).toBeLessThan(
    65,
  );
});

test('undoes, restores and permanently deletes a file @scenario:my-files-trash', async ({
  page,
}) => {
  const { dialog, table } = await openMyFiles(page);
  await mockTrash(page);
  const row = table.getByRole('row').filter({ hasText: files[1].filename });
  const move = async () => {
    await row.getByRole('checkbox').click();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Move to Trash' }).click();
    await expect(row).toHaveCount(0);
  };
  await move();
  await page.route(
    '**/api/files/trash/actions/restore',
    (route) => route.fulfill({ status: 503 }),
    { times: 1 },
  );
  await dialog.getByRole('button', { name: 'Undo' }).click();
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(row).toBeVisible();
  await move();
  const filesTop = (await dialog.locator('#my-files-list').boundingBox())!.y;
  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  expect((await dialog.locator('#my-files-trash-list').boundingBox())!.y).toBeCloseTo(filesTop, 0);
  await dialog.getByRole('button', { name: 'Actions: ' + files[1].filename }).click();
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await expect(dialog.getByText('Trash is empty.')).toBeVisible();
  await dialog.getByRole('radio', { name: 'Files', exact: true }).click();
  await move();
  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  await dialog.getByRole('button', { name: 'Actions: ' + files[1].filename }).click();
  const restoreItem = page.getByRole('menuitem', { name: 'Restore', exact: true });
  const purgeItem = page.getByRole('menuitem', { name: 'Delete permanently', exact: true });
  await expect(restoreItem).toBeVisible();
  await expect(purgeItem).toBeVisible();
  const menuChecks = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).filter(
      (el) => el.getBoundingClientRect().height > 0,
    );
    const restore = items.find((el) => el.textContent?.trim() === 'Restore')!;
    const purge = items.find((el) => el.textContent?.trim() === 'Delete permanently')!;
    return {
      restoreTitleAncestor: restore.closest('[title]')?.getAttribute('title') ?? null,
      purgeTitleAncestor: purge.closest('[title]')?.getAttribute('title') ?? null,
      restoreColor: getComputedStyle(restore).color,
      purgeRestColor: getComputedStyle(purge).color,
      purgeRestIconColor: getComputedStyle(purge.querySelector('svg')!).color,
      heightDiff: Math.abs(
        restore.getBoundingClientRect().height - purge.getBoundingClientRect().height,
      ),
    };
  });
  expect(menuChecks.restoreTitleAncestor).toBeNull();
  expect(menuChecks.purgeTitleAncestor).toBeNull();
  expect(menuChecks.purgeRestColor).not.toBe(menuChecks.restoreColor);
  expect(menuChecks.purgeRestIconColor).toBe(menuChecks.purgeRestColor);
  expect(menuChecks.heightDiff).toBeLessThanOrEqual(1);
  await purgeItem.hover();
  const purgeHover = await purgeItem.evaluate((el) => ({
    color: getComputedStyle(el).color,
    iconColor: getComputedStyle(el.querySelector('svg')!).color,
  }));
  expect(purgeHover.color).toBe(menuChecks.purgeRestColor);
  expect(purgeHover.iconColor).toBe(menuChecks.purgeRestColor);
  await purgeItem.click();
  const purge = page.getByRole('dialog', { name: 'Delete permanently', exact: true });
  await expect(purge).toHaveAccessibleDescription(
    `Permanently delete ${files[1].filename}? This cannot be undone.`,
  );
  await purge.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog.getByText(files[1].filename)).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Delete permanently' })).toBeFocused();
  await page.getByRole('menuitem', { name: 'Delete permanently' }).click();
  await purge.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(dialog.getByText('Trash is empty.')).toBeVisible();
});

test('an open Trash view drops a file when its restore deadline passes @scenario:my-files-trash-expiry', async ({
  page,
}) => {
  const { dialog } = await openMyFiles(page);
  const start = new Date();
  await page.clock.install({ time: start });
  const timeout = 60000;
  await page.route('**/api/files/trash*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/files/trash') return route.fallback();
    return route.fulfill({
      json: {
        nextCursor: null,
        files: [
          {
            ...files[1],
            trashedAt: start.toISOString(),
            purgeAfter: new Date(start.getTime() + timeout).toISOString(),
          },
        ],
      },
    });
  });
  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  const restore = dialog.getByRole('button', {
    name: 'Actions: ' + files[1].filename,
    exact: true,
  });
  await expect(restore).toBeVisible();
  await page.clock.fastForward(timeout);
  await expect(dialog.getByText('Trash is empty.')).toBeVisible();
  await expect(restore).toHaveCount(0);
});

test('loads the next Trash page near the end and retries by keyboard @scenario:my-files-trash-paging', async ({
  page,
}) => {
  const { dialog } = await openMyFiles(page);
  let retry = false;
  const rows = files.slice(0, 101).map((file) => ({
    ...file,
    trashedAt: new Date().toISOString(),
    purgeAfter: new Date(Date.now() + 86400000).toISOString(),
  }));
  await page.route('**/api/files/trash*', (route) => {
    const next = new URL(route.request().url()).searchParams.get('cursor');
    if (!next) return route.fulfill({ json: { files: rows.slice(0, 100), nextCursor: 'second' } });
    if (!retry) return route.fulfill({ status: 503 });
    return route.fulfill({ json: { files: rows.slice(100), nextCursor: null } });
  });
  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  const list = dialog.locator('#my-files-trash-list');
  await expect(list.getByRole('button', { name: 'Load more' })).toBeAttached();
  await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  const button = list.getByRole('button', { name: 'Retry' });
  await expect(button).toBeVisible({ timeout: 20000 });
  retry = true;
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('status')).toHaveText('101 files loaded in Trash');
  await expect(list.getByText(rows[100].filename, { exact: true })).toBeVisible();
});

test('generated image names stay readable in the library and trash @scenario:library-generated-names', async ({
  page,
}) => {
  const generated = {
    ...files[0],
    context: FileContext.image_generation,
    type: 'image/png',
    filename: files[0].file_id + '-research.png',
  };
  const original = { ...files[1], filename: files[1].file_id + '-upload.png' };
  const savedImage = {
    ...files[2],
    context: FileContext.image_generation,
    type: 'image/png',
    filename: 'aaa-storage-key.png',
    originalName: 'z-upload.png',
  };
  await page.route('**/api/files/trash*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/files/trash') return route.fallback();
    return route.fulfill({
      json: {
        files: [
          {
            ...generated,
            trashedAt: new Date().toISOString(),
            purgeAfter: new Date(Date.now() + 86400000).toISOString(),
          },
        ],
        nextCursor: null,
      },
    });
  });
  const { dialog } = await openMyFiles(page, [savedImage, original, generated]);
  await expect(dialog.getByLabel('research.png', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel(original.filename, { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('z-upload.png', { exact: true })).toBeVisible();
  // Sorting A to Z orders by display name (research.png < virtual-file-1-upload.png < z-upload.png)
  await dialog.getByRole('button', { name: 'Sort', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'A to Z', exact: true }).click();
  const rows = dialog.getByRole('table').locator('tbody tr');
  await expect(rows.nth(0)).toContainText('research.png');
  await expect(rows.nth(1)).toContainText(original.filename);
  await expect(rows.nth(2)).toContainText('z-upload.png');
  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  await expect(dialog.getByText('research.png', { exact: true })).toBeVisible();
});

test('phone file actions return to the row menu @scenario:library-mobile-details', async ({
  page,
}) => {
  const { dialog } = await openMyFiles(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const row = dialog.getByRole('row').filter({ hasText: files[1].filename });
  const trigger = row.getByRole('button', { name: 'Actions: ' + files[1].filename });
  await expect(row.getByRole('button', { name: /^Delete:/ })).toHaveCount(0);
  await trigger.click();
  const remove = page.getByRole('menuitem', { name: 'Delete', exact: true });
  await remove.click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(remove).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('one arrow key opens a file row menu on its first item @scenario:library-row-menu-keyboard', async ({
  page,
}) => {
  const { dialog } = await openMyFiles(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const row = dialog.getByRole('row').filter({ hasText: files[1].filename });
  const trigger = row.getByRole('button', { name: 'Actions: ' + files[1].filename });
  const items = page.getByRole('menuitem');

  await trigger.press('ArrowDown');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(items).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.press('Enter');
  await expect(items.first()).toBeFocused();
});

test('switches Files and Trash via animated Radio and supports shift-range, keyboard nav, and paged retry @scenario:my-files-radio-and-paging', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  let allowSecondPage = false;
  await page.route('**/api/files*', (route) => {
    const url = new URL(route.request().url());
    if (
      url.pathname === '/api/files' &&
      url.searchParams.get('cursor') === '50' &&
      !allowSecondPage
    ) {
      return route.fulfill({ status: 503 });
    }
    return fulfillFilesRoute(route, files);
  });
  await page.route('**/api/files/trash*', (route) =>
    route.fulfill({ json: { files: [], nextCursor: null, total: 0 } }),
  );
  await page.goto('/c/new', { timeout: 15000 });
  await page.getByTestId('nav-user').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  const table = dialog.getByRole('table');
  await expect(table.locator('tbody tr[aria-rowindex="2"]')).toBeVisible();

  // Radio semantics and keyboard toggle between Files and Trash
  const group = dialog.getByRole('radiogroup', { name: 'File library' });
  const filesRadio = group.getByRole('radio', { name: 'Files', exact: true });
  const trashRadio = group.getByRole('radio', { name: 'Trash', exact: true });
  await expect(filesRadio).toHaveAttribute('aria-checked', 'true');
  await filesRadio.focus();
  await page.keyboard.press('ArrowRight');
  await expect(trashRadio).toBeFocused();
  await expect(trashRadio).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByText('Trash is empty.')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(filesRadio).toBeFocused();
  await expect(filesRadio).toHaveAttribute('aria-checked', 'true');

  // Shift-range selection across rows 0..3
  const row0Checkbox = table.locator('tbody tr[aria-rowindex="2"]').getByRole('checkbox');
  const row3Checkbox = table.locator('tbody tr[aria-rowindex="5"]').getByRole('checkbox');
  await row0Checkbox.click();
  await row3Checkbox.click({ modifiers: ['Shift'] });
  await expect(dialog.getByRole('status').filter({ hasText: '4 selected' })).toBeVisible();

  // Keyboard row navigation with ArrowDown
  await row0Checkbox.focus();
  await page.keyboard.press('ArrowDown');
  await expect(table.locator('tbody tr[aria-rowindex="3"]').getByRole('checkbox')).toBeFocused();

  // Scroll to bottom of page 1 -> page 2 fails -> Retry loads page 2 while preserving selection
  const scroller = dialog.locator('#my-files-list');
  await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const retry = scroller.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible({ timeout: 15000 });
  allowSecondPage = true;
  await retry.click();
  await expect(scroller.getByRole('status')).toHaveText('100 files loaded');
  // Selection survives across pages
  await expect(dialog.getByRole('status').filter({ hasText: '4 selected' })).toBeVisible();
});
