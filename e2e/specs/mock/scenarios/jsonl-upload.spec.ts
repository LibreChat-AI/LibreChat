import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint, uniqueName } from '../helpers';
import { loginAdmin, requestResult } from '../content-filters.helpers';

/**
 * Browsers on Linux and Windows report an empty MIME type for `.jsonl` and `.ndjson` files
 * selected from disk, while some OS registries and HTTP clients report aliases such as
 * `application/jsonl` or `application/x-ndjson`. Verify both paths upload cleanly as
 * `text/plain` while unknown extensions with an empty browser MIME type remain refused.
 */

type UploadedFile = {
  file_id: string;
  filepath: string;
  source?: string;
};

async function openComposer(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
}

async function attachFile(
  page: Page,
  input: string | { name: string; mimeType: string; buffer: Buffer },
) {
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools' });
  const localUpload = palette.getByRole('button', {
    name: /^(From Local Computer|Upload to Provider)$/,
  });
  await expect(localUpload).toBeVisible();

  const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), localUpload.click()]);
  await fileChooser.setFiles(input);
}

async function deleteUploadedFiles(
  request: APIRequestContext,
  files: UploadedFile[],
): Promise<void> {
  if (files.length === 0) {
    return;
  }
  const token = await loginAdmin(request);
  const result = await requestResult(request, {
    path: '/api/files',
    token,
    method: 'DELETE',
    data: { files },
  });
  expect([200, 204], `file cleanup failed: ${result.text}`).toContain(result.status);
}

test('jsonl and ndjson files with empty browser MIME type upload as text/plain @scenario:jsonl-and-ndjson-uploads-with-empty-mime-type-succeed', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  await openComposer(page);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-jsonl-'));
  const uploaded: UploadedFile[] = [];

  try {
    /** Real files on disk let Chromium compute `File.type` from the OS (empty on Linux). */
    for (const ext of ['jsonl', 'ndjson']) {
      const name = `${uniqueName('records')}.${ext}`;
      const filePath = path.join(tempDir, name);
      fs.writeFileSync(filePath, '{"id":1,"kind":"alpha"}\n{"id":2,"kind":"beta"}\n', 'utf8');

      const uploadResponse = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/files' &&
          response.request().method() === 'POST',
      );

      await attachFile(page, filePath);

      const response = await uploadResponse;
      expect(response.status(), await response.text()).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.type).toBe('text/plain');
      expect(body.filename).toBe(name);

      if (typeof body.file_id === 'string' && typeof body.filepath === 'string') {
        uploaded.push({
          file_id: body.file_id,
          filepath: body.filepath,
          ...(typeof body.source === 'string' ? { source: body.source } : {}),
        });
      }

      await expect(
        page.getByTestId('composer-tray').getByText(name, { exact: true }),
      ).toBeVisible();
    }

    /** Also verify a browser-reported JSON Lines MIME alias normalizes cleanly in the composer. */
    const aliasName = `${uniqueName('alias')}.jsonl`;
    const aliasResponsePromise = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/files' && response.request().method() === 'POST',
    );
    await attachFile(page, {
      name: aliasName,
      mimeType: 'application/jsonl',
      buffer: Buffer.from('{"id":3}\n', 'utf8'),
    });
    const aliasResponse = await aliasResponsePromise;
    expect(aliasResponse.status(), await aliasResponse.text()).toBe(200);
    const aliasBody = (await aliasResponse.json()) as Record<string, unknown>;
    expect(aliasBody.type).toBe('text/plain');
    expect(aliasBody.filename).toBe(aliasName);
    if (typeof aliasBody.file_id === 'string' && typeof aliasBody.filepath === 'string') {
      uploaded.push({
        file_id: aliasBody.file_id,
        filepath: aliasBody.filepath,
        ...(typeof aliasBody.source === 'string' ? { source: aliasBody.source } : {}),
      });
    }
    await expect(
      page.getByTestId('composer-tray').getByText(aliasName, { exact: true }),
    ).toBeVisible();

    await expect(page.getByText(/Unable to determine file type|Unsupported file type/)).toHaveCount(
      0,
    );

    /** Exercise server-side multer normalization directly for an unnormalized alias. */
    const token = await loginAdmin(request);
    const directName = `${uniqueName('stream')}.ndjson`;
    const directUpload = await requestResult(request, {
      path: '/api/files',
      token,
      method: 'POST',
      multipart: {
        endpoint: MOCK_ENDPOINTS[1].label,
        endpointType: 'custom',
        message_file: 'true',
        file_id: randomUUID(),
        file: {
          name: directName,
          mimeType: 'application/x-ndjson',
          buffer: Buffer.from('{"id":1}\n{"id":2}\n', 'utf8'),
        },
      },
    });
    expect(directUpload.status, directUpload.text).toBe(200);
    const directBody = (directUpload.body ?? {}) as Record<string, unknown>;
    expect(directBody.type).toBe('text/plain');
    expect(directBody.filename).toBe(directName);
    if (typeof directBody.file_id === 'string' && typeof directBody.filepath === 'string') {
      uploaded.push({
        file_id: directBody.file_id,
        filepath: directBody.filepath,
        ...(typeof directBody.source === 'string' ? { source: directBody.source } : {}),
      });
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    await deleteUploadedFiles(request, uploaded);
  }
});

test('unknown extension with empty browser MIME type is still refused @scenario:unknown-extension-with-empty-mime-type-is-refused', async ({
  page,
}) => {
  test.setTimeout(90000);
  await openComposer(page);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-unknown-'));
  try {
    const name = `${uniqueName('unknown')}.unregisteredext`;
    const filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, 'opaque content\n', 'utf8');

    await attachFile(page, filePath);

    const toast = page.locator('.toast-root[data-state="open"]');
    await expect(toast).toContainText(`Unable to determine file type for: ${name}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
