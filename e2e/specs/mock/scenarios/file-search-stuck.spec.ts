import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Browser, Locator, Page } from '@playwright/test';
import type { UploadedFile } from '../helpers';
import {
  RAG_API_BASE,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  sendMessage,
  uniqueName,
  getRagEmbedded,
  enableFileSearch,
  resetProvisioning,
  selectMockEndpoint,
  uploadViaUnifiedButton,
} from '../helpers';
import { openSidebar } from './sidebar';
import { withMongo } from '../db';

/**
 * A file whose first file_search upload fails without a clear outcome stays locked, because
 * vectors may exist for it, and a permanent delete can fail. These scenarios cover what a person
 * can do with such a file afterwards.
 */

const setEmbedMode = (page: Page, mode: 'fail' | 'drop') =>
  page.request.post(`${RAG_API_BASE}/__debug/embed`, { data: { mode } });

const readFile = (fileId: string) =>
  withMongo((db) => db.collection('files').findOne({ file_id: fileId }));

/** Attaches a file for File Search; nothing indexes it until a search runs. */
async function uploadForFileSearch(page: Page, mode?: 'fail' | 'drop') {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  await resetProvisioning(page);
  if (mode) await setEmbedMode(page, mode);
  await enableFileSearch(page);
  const name = `${uniqueName('stuck')}.csv`;
  const response = await uploadViaUnifiedButton(page, {
    name,
    mimeType: 'text/csv',
    content: 'a,b\n1,2\n',
  });
  expect(response.ok()).toBeTruthy();
  const { file_id: fileId = '' } = (await response.json()) as UploadedFile;
  return { name, fileId };
}

/** Attaches a file and lets a file_search call try, and fail, to index it. */
async function failIndexing(page: Page, mode: 'fail' | 'drop') {
  const { name, fileId } = await uploadForFileSearch(page, mode);
  await sendMessage(page, `E2E_FILE_SEARCH:${uniqueName('search')}`);
  await expect
    .poll(async () => (await getRagEmbedded(page)).map((e) => e.file_id), { timeout: 30000 })
    .toContain(fileId);
  await expect
    .poll(async () => (await readFile(fileId))?.storageOperations?.provisioning?.length, {
      timeout: 30000,
    })
    .toBe(1);
  return { name, fileId };
}

/** Selects the file in the file library and confirms moving it to Trash. */
async function moveToTrash(page: Page, name: string) {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await openSidebar(page);
  await page.getByTestId('nav-user').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  const row = dialog.getByRole('row').filter({ hasText: name });
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.getByRole('checkbox').click();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  return { dialog, row };
}

test.afterEach(async ({ page }) => {
  await resetProvisioning(page);
  await withMongo((db) => db.collection('files').deleteMany({ filename: /^stuck/ }));
});

test('a file can be deleted after file search reported that it could not index it @scenario:file-search-failed-index-deletable', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const { name, fileId } = await failIndexing(page, 'fail');
  const { dialog, row } = await moveToTrash(page, name);
  await expect(row).toHaveCount(0);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('moved-to-trash.png') });

  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
  await dialog.getByRole('button', { name: `Actions: ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Delete permanently' }).click();
  await page
    .getByRole('dialog', { name: 'Delete permanently', exact: true })
    .getByRole('button', { name: 'Delete permanently' })
    .click();
  await expect.poll(() => readFile(fileId), { timeout: 15000 }).toBeNull();
});

test('a file says when it can be deleted while file search may still be indexing it @scenario:file-search-unanswered-index-waits', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const { name, fileId } = await failIndexing(page, 'drop');
  const { dialog, row } = await moveToTrash(page, name);
  await expect(dialog.getByText(/You can delete them after .+ at the latest\./)).toBeVisible();
  await expect(row).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('kept-until.png') });

  await withMongo((db) =>
    db.collection('files').updateOne(
      { file_id: fileId },
      {
        $set: {
          'storageOperations.searchUploads.0.startedAt': new Date(Date.now() - 25 * 3_600_000),
        },
      },
    ),
  );
  const retry = await moveToTrash(page, name);
  await expect(retry.row).toHaveCount(0);
});

test('a file locked by an older version is kept and points to an administrator @scenario:file-search-legacy-lock-kept', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const { name, fileId } = await failIndexing(page, 'fail');
  await withMongo((db) =>
    db
      .collection('files')
      .updateOne({ file_id: fileId }, { $unset: { 'storageOperations.searchUploads': '' } }),
  );
  const { dialog, row } = await moveToTrash(page, name);
  await expect(dialog.getByText(/ask your administrator to release them/)).toBeVisible();
  await expect(row).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('kept-admin.png') });
  expect((await readFile(fileId))?.storageOperations?.provisioning).toHaveLength(1);
});

test('an account with a file that cannot be deleted yet keeps its chats and says why @scenario:account-deletion-locked-file', async ({
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(150000);
  const { context, page, register } = await newPerson(browser, baseURL);
  try {
    const { name, fileId } = await failIndexing(page, 'drop');
    const owned = await register.owned();
    expect(await owned()).toEqual({ users: 1, chats: 1, files: 1 });

    const { dialog, confirm } = await openAccountDeletion(page, register.email);
    await confirm.click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toContainText(name, { timeout: 30000 });
    await expect(alert).toContainText(/Try again after .+\d{4}/);
    await page.screenshot({ path: testInfo.outputPath('account-kept.png') });
    expect(await owned()).toEqual({ users: 1, chats: 1, files: 1 });

    await withMongo((db) =>
      db.collection('files').updateOne(
        { file_id: fileId },
        {
          $set: {
            'storageOperations.searchUploads.0.startedAt': new Date(Date.now() - 25 * 3_600_000),
          },
        },
      ),
    );
    await confirm.click();
    await expect.poll(owned, { timeout: 30000 }).toEqual({ users: 0, chats: 0, files: 0 });
  } finally {
    await context.close();
  }
});

/** Signs in a person of their own, whose account a scenario may try to delete. */
async function newPerson(browser: Browser, baseURL: string | undefined) {
  const email = `stuck-${randomUUID()}@example.com`;
  const password = 'Stuck-Account-1!';
  const context = await browser.newContext({
    baseURL,
    serviceWorkers: 'block',
    storageState: undefined,
  });
  const page = await context.newPage();
  const registered = await page.request.post('/api/auth/register', {
    data: { email, name: 'Stuck Account', password, confirm_password: password },
  });
  expect(registered.ok()).toBeTruthy();
  const login = await page.request.post('/api/auth/login', { data: { email, password } });
  expect(login.ok()).toBeTruthy();
  /** A counter of what the person still owns. */
  const owned = async () => {
    const user = await withMongo((db) => db.collection('users').findOne({ email }));
    return () =>
      withMongo(async (db) => ({
        users: await db.collection('users').countDocuments({ email }),
        chats: await db.collection('conversations').countDocuments({ user: String(user?._id) }),
        files: await db.collection('files').countDocuments({ user: user?._id }),
      }));
  };
  return { context, page, register: { email, owned } };
}

async function openAccountDeletion(page: Page, email: string) {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await page.getByTestId('nav-user').click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: 'Account' }).click();
  await page.getByRole('button', { name: 'Delete account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete account - are you sure?' });
  await dialog.getByLabel('Please enter your account email').fill(email);
  const confirm = dialog.getByRole('button', { name: 'Permanently delete my account' });
  return { dialog, confirm };
}

/** Opens the Trash of the file library the dialog is showing. */
async function showTrash(dialog: Locator) {
  await dialog.getByRole('radio', { name: 'Trash', exact: true }).click();
}

test('a file that cannot be deleted for good stays in Trash and can be restored @scenario:file-trash-delete-refused-kept', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const { name, fileId } = await uploadForFileSearch(page);
  await sendMessage(page, `E2E_FILE_SEARCH:${uniqueName('search')}`);
  await expect.poll(async () => (await readFile(fileId))?.embedded, { timeout: 30000 }).toBe(true);

  const { dialog } = await moveToTrash(page, name);
  await showTrash(dialog);
  await dialog.getByRole('button', { name: `Actions: ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Delete permanently' }).click();
  await page
    .getByRole('dialog', { name: 'Delete permanently', exact: true })
    .getByRole('button', { name: 'Delete permanently' })
    .click();

  await expect(dialog.getByRole('alert')).toContainText("file deletion isn't fully set up");
  await expect(dialog.getByRole('listitem').filter({ hasText: name })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('refused-kept.png') });
  await dialog.getByRole('button', { name: `Actions: ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await expect(dialog.getByRole('listitem').filter({ hasText: name })).toHaveCount(0);
  await expect.poll(async () => (await readFile(fileId))?.trashedAt ?? null).toBeNull();
});

test('a half deleted file is listed in Trash without Restore and can be deleted again @scenario:file-trash-half-deleted-listed', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const { name, fileId } = await uploadForFileSearch(page);
  await moveToTrash(page, name);
  // A server stopped after claiming the file, before it could mark the purge retryable.
  const before = new Date(Date.now() - 86_400_000);
  await withMongo((db) =>
    db.collection('files').updateOne(
      { file_id: fileId },
      {
        $set: {
          purgeAfter: before,
          purgeStartedAt: new Date(),
          'storageOperations.deleting': randomUUID(),
          'storageOperations.heartbeat': before,
          'storageOperations.deletionPending': true,
        },
      },
    ),
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await openSidebar(page);
  await page.getByTestId('nav-user').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  await showTrash(dialog);

  const row = dialog.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText("this file can't be restored");
  await page.screenshot({ path: testInfo.outputPath('half-deleted.png') });
  await dialog.getByRole('button', { name: `Actions: ${name}` }).click();
  await expect(page.getByRole('menuitem', { name: 'Restore' })).toBeDisabled();
  await page.getByRole('menuitem', { name: 'Delete permanently' }).click();
  await page
    .getByRole('dialog', { name: 'Delete permanently', exact: true })
    .getByRole('button', { name: 'Delete permanently' })
    .click();
  await expect.poll(() => readFile(fileId), { timeout: 15000 }).toBeNull();
});

test('an account is kept and says an administrator has to finish the setup @scenario:account-deletion-setup-needed', async ({
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(150000);
  const { context, page, register } = await newPerson(browser, baseURL);
  try {
    const { name, fileId } = await uploadForFileSearch(page);
    await sendMessage(page, `E2E_FILE_SEARCH:${uniqueName('search')}`);
    await expect
      .poll(async () => (await readFile(fileId))?.embedded, { timeout: 30000 })
      .toBe(true);
    const owned = await register.owned();

    const { dialog, confirm } = await openAccountDeletion(page, register.email);
    await confirm.click();

    const alert = dialog.getByRole('alert');
    await expect(alert).toContainText("File deletion isn't fully set up", { timeout: 30000 });
    await expect(alert).toContainText(name);
    await page.screenshot({ path: testInfo.outputPath('account-setup.png') });
    expect(await owned()).toEqual({ users: 1, chats: 1, files: 1 });
  } finally {
    await context.close();
  }
});
