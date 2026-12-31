import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';

/** What a person sees while the service that reads documents is busy, away or refuses a file. */
const SAMPLE = path.resolve(__dirname, '../../../../packages/api/src/files/documents/sample.docx');
const NAME = 'sample.docx';

async function attachDocument(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const localUpload = page
    .getByRole('dialog', { name: 'Attach and tools' })
    .getByRole('button', { name: /^(From local computer|Upload to provider)$/ });
  const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), localUpload.click()]);
  await fileChooser.setFiles(SAMPLE);
}

const openToast = (page: Page) => page.locator('.toast-root[data-state="open"]');

test('a document whose text could not be read stays attached, with the reason @scenario:document-stays-attached-while-the-document-service-is-away', async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.route('**/api/files', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      json: {
        _id: 'document',
        user: 'user',
        file_id: 'document',
        temp_file_id: 'document',
        filename: NAME,
        filepath: `/uploads/${NAME}`,
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        object: 'file',
        bytes: 1024,
        usage: 0,
        embedded: false,
        warning: 'com_ui_files_extraction_unavailable',
      },
    });
  });

  await attachDocument(page);
  await expect(openToast(page)).toContainText(
    `"${NAME}" was uploaded, but documents can't be read right now`,
  );
  await expect(page.getByRole('button', { name: 'Remove file' })).toBeVisible();
});

const refusals = [
  { status: 503, message: 'com_error_files_documents_busy', text: 'Too many documents' },
  {
    status: 503,
    message: 'com_error_files_documents_unavailable',
    text: "Documents can't be read right now. Try again in a few minutes.",
  },
  {
    status: 422,
    message: 'com_error_files_document_unreadable',
    text: 'It may be password-protected, damaged or too large.',
  },
];

for (const { status, message, text } of refusals) {
  test(`${message} is shown as text @scenario:refused-document-says-why-${message}`, async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.route('**/api/files', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      await route.fulfill({ status, json: { message } });
    });

    await attachDocument(page);
    await expect(openToast(page)).toContainText(text);
    await expect(openToast(page)).not.toContainText('com_error');
  });
}
