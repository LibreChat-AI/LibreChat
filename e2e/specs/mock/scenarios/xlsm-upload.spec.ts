import path from 'node:path';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint, uniqueName } from '../helpers';

const CANONICAL_XLSM_MIME = 'application/vnd.ms-excel.sheet.macroEnabled.12';
const LOWERCASE_XLSM_MIME = 'application/vnd.ms-excel.sheet.macroenabled.12';
const SAMPLE_XLSX_PATH = path.resolve(
  __dirname,
  '../../../../packages/api/src/files/documents/sample.xlsx',
);

let cachedXlsmBuffer: Buffer | undefined;

async function buildXlsmBuffer(): Promise<Buffer> {
  if (cachedXlsmBuffer) {
    return cachedXlsmBuffer;
  }
  const zip = await JSZip.loadAsync(await readFile(SAMPLE_XLSX_PATH));
  const contentTypes = await zip.file('[Content_Types].xml')!.async('string');
  zip.file(
    '[Content_Types].xml',
    contentTypes.replace(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
    ),
  );
  zip.file('xl/vbaProject.bin', Buffer.from('vba-project-placeholder'));
  cachedXlsmBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  return cachedXlsmBuffer;
}

async function openComposer(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
}

async function attachXlsmAndWaitForUpload(
  page: Page,
  { name, mimeType }: { name: string; mimeType: string },
) {
  const buffer = await buildXlsmBuffer();
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools' });
  const localUpload = palette.getByRole('button', {
    name: /^(From Local Computer|Upload to Provider)$/,
  });
  await expect(localUpload).toBeVisible();

  const uploadResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/files' && response.request().method() === 'POST',
  );
  const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), localUpload.click()]);
  await fileChooser.setFiles({ name, mimeType, buffer });
  return uploadResponse;
}

test('uploading a macro-enabled Excel workbook extracts its sheets and attaches it as a spreadsheet @scenario:uploading-xlsm-workbook-extracts-sheets-and-attaches-as-spreadsheet', async ({
  page,
}) => {
  test.setTimeout(90000);
  await openComposer(page);

  const name = `${uniqueName('macros')}.xlsm`;
  const response = await attachXlsmAndWaitForUpload(page, { name, mimeType: CANONICAL_XLSM_MIME });
  expect(response.status()).toBe(200);

  const uploaded = (await response.json()) as {
    type?: string;
    text?: string;
    filename?: string;
  };
  expect(uploaded.type).toBe(CANONICAL_XLSM_MIME);
  expect(uploaded.text).toContain('Sheet One:');
  expect(uploaded.text).toContain('Data,on,first,sheet');

  await expect(page.getByText(name)).toBeVisible();
  await expect(page.getByText('Spreadsheet', { exact: true }).first()).toBeVisible();
  await expect(page.locator('.toast-root[data-state="open"]')).toHaveCount(0);
});

test('uploading an xlsm workbook with Linux lowercase or empty MIME normalizes and succeeds @scenario:uploading-xlsm-with-linux-lowercase-or-empty-mime-normalizes-and-succeeds', async ({
  page,
}) => {
  test.setTimeout(90000);
  await openComposer(page);

  for (const [label, mimeType] of [
    ['linux-lower', LOWERCASE_XLSM_MIME],
    ['empty-mime', ''],
  ] as const) {
    const name = `${uniqueName(label)}.xlsm`;
    const response = await attachXlsmAndWaitForUpload(page, { name, mimeType });
    expect(response.status()).toBe(200);

    const uploaded = (await response.json()) as { type?: string; text?: string };
    expect(uploaded.type).toBe(CANONICAL_XLSM_MIME);
    expect(uploaded.text).toContain('Sheet One:');
    await expect(page.getByText(name)).toBeVisible();
  }

  await expect(page.locator('.toast-root[data-state="open"]')).toHaveCount(0);
});
