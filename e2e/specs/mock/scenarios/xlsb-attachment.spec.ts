import JSZip from 'jszip';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { UploadedFile } from '../helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  fetchJson,
  uniqueName,
  messagesView,
  waitForUpload,
  getAccessToken,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { inOneProject } from './lint.helpers';

/**
 * An .xlsb workbook attached to a chat is accepted (including with the IANA/Windows mixed-case
 * MIME type), extracted to CSV text by the spreadsheet worker, and delivered to the model. A
 * malformed .xlsb fails cleanly without exposing raw SheetJS parser internals.
 */
const XLSB_CANONICAL = 'application/vnd.ms-excel.sheet.binary.macroenabled.12';
const XLSB_MIXED_CASE = 'application/vnd.ms-excel.sheet.binary.macroEnabled.12';
const SAMPLE_XLSB_PATH = path.resolve(
  __dirname,
  '../../../../packages/api/src/files/documents/sample.xlsb',
);
const EXPECTED_ROW = 'Data,on,first,sheet';

test('an uploaded .xlsb workbook reaches the model as extracted text @scenario:xlsb-upload-reaches-model-as-text', async ({
  page,
}) => {
  inOneProject();
  test.setTimeout(120000);
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);

  const name = `${uniqueName('workbook')}.xlsb`;
  const buffer = await readFile(SAMPLE_XLSB_PATH);

  const upload = waitForUpload(page);
  await page.getByRole('button', { name: 'Attach and tools', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools', exact: true });
  const source = palette.getByRole('button', {
    name: /^(From local computer|Upload to provider)$/,
  });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), source.click()]);
  await chooser.setFiles({ name, mimeType: XLSB_MIXED_CASE, buffer });

  const response = await upload;
  expect(response.ok()).toBeTruthy();
  const uploaded = (await response.json()) as UploadedFile;
  expect(uploaded.type).toBe(XLSB_CANONICAL);
  expect(uploaded.llmDeliveryPath).toBe('text');

  const token = await getAccessToken(page);
  await expect
    .poll(
      async () =>
        (
          await fetchJson<{ text?: string }>(
            page,
            `/api/files/${encodeURIComponent(uploaded.file_id ?? '')}/preview`,
            token,
          )
        ).text,
      { timeout: 15000 },
    )
    .toBe('Sheet One:\nData,on,first,sheet\nSecond Sheet:\nData,On\nSecond,Sheet\n');

  const tray = page.getByTestId('composer-tray');
  await expect(tray.getByRole('button', { name, exact: true })).toBeVisible({ timeout: 15000 });
  await expect(tray.getByText('Spreadsheet', { exact: true })).toBeVisible();

  await sendMessageAndWaitForCompletion(page, 'Summarize the workbook.');

  await sendMessageAndWaitForCompletion(page, `E2E_ASSERT_HISTORY:${EXPECTED_ROW}`);
  await expect(
    messagesView(page).getByText(`E2E history assertion present: ${EXPECTED_ROW}`),
  ).toBeVisible({ timeout: 30000 });
});

test('a malformed .xlsb upload rejects with a safe error toast @scenario:malformed-xlsb-upload-shows-safe-error', async ({
  page,
}) => {
  inOneProject();
  test.setTimeout(90000);
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);

  const zip = new JSZip();
  zip.file('mimetype', XLSB_CANONICAL);
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const name = `${uniqueName('malformed')}.xlsb`;

  const upload = waitForUpload(page);
  await page.getByRole('button', { name: 'Attach and tools', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools', exact: true });
  const source = palette.getByRole('button', {
    name: /^(From local computer|Upload to provider)$/,
  });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), source.click()]);
  await chooser.setFiles({ name, mimeType: XLSB_CANONICAL, buffer });

  const response = await upload;
  expect(response.ok()).toBeFalsy();
  expect(response.status()).toBe(422);
  const body = (await response.json()) as { message?: string };
  expect(body.message).toBe('com_error_files_document_unreadable');

  const toast = page.locator('.toast-root[data-state="open"]');
  await expect(toast).toBeVisible({ timeout: 15000 });
  await expect(toast).toContainText(name);
  await expect(toast).toContainText("This document can't be read.");
});
