import { randomUUID } from 'crypto';
import type { Page } from '@playwright/test';
import { getAccessToken, requestJson } from '../helpers';
import { expect, test } from '../fixtures';
import { openPanel } from './panels';

type TagRow = { tag: string; description?: string };

const suffix = () => randomUUID().slice(0, 6);

async function createTag(page: Page, token: string, tag: string) {
  await requestJson<TagRow>(page, {
    path: '/api/tags',
    token,
    method: 'POST',
    body: { tag, description: '', addToConversation: false },
  });
}

async function listTags(page: Page, token: string): Promise<TagRow[]> {
  return requestJson<TagRow[]>(page, { path: '/api/tags', token });
}

async function deleteTagBestEffort(page: Page, token: string, tag: string) {
  await requestJson<unknown>(page, {
    path: `/api/tags/${encodeURIComponent(tag)}`,
    token,
    method: 'DELETE',
  }).catch(() => undefined);
}

test.describe('bookmarks with percent signs', () => {
  test('a user renames and deletes a bookmark with % in the Bookmarks panel @scenario:bookmark-percent-rename-and-delete', async ({
    page,
  }) => {
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const id = suffix();
    const initialTag = `Q4 50% target ${id}`;
    const renamedTag = `Q4 75% goal ${id}`;

    try {
      await createTag(page, token, initialTag);
      /** The page asks for the bookmarks once, and may have done so before this one existed. */
      await page.goto('/c/new', { timeout: 15000 });
      await openPanel(page, 'bookmarks', 'Bookmarks');

      const list = page.getByRole('list', { name: 'Bookmarks', exact: true });
      const initialRow = list.getByRole('listitem').filter({ hasText: initialTag });
      await expect(initialRow).toBeVisible({ timeout: 15000 });

      await initialRow.hover();
      await initialRow.getByRole('button', { name: 'Edit Bookmark', exact: true }).click();

      const editDialog = page.getByRole('dialog');
      await expect(editDialog).toBeVisible();
      const titleInput = editDialog.getByRole('textbox', { name: 'Title' });
      await titleInput.fill(renamedTag);

      const [putResponse] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.request().method() === 'PUT' && new URL(r.url()).pathname.startsWith('/api/tags/'),
          { timeout: 15000 },
        ),
        editDialog.getByRole('button', { name: 'Save', exact: true }).click(),
      ]);
      expect(putResponse.status()).toBe(200);
      await expect(editDialog).toBeHidden();

      const renamedRow = list.getByRole('listitem').filter({ hasText: renamedTag });
      await expect(renamedRow).toBeVisible({ timeout: 15000 });
      await expect(initialRow).toHaveCount(0);

      await renamedRow.hover();
      await renamedRow.getByRole('button', { name: 'Delete Bookmark', exact: true }).click();

      const deleteDialog = page.getByRole('dialog', { name: 'Delete Bookmark' });
      await expect(deleteDialog).toBeVisible();

      const [deleteResponse] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.request().method() === 'DELETE' && new URL(r.url()).pathname.startsWith('/api/tags/'),
          { timeout: 15000 },
        ),
        deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click(),
      ]);
      expect(deleteResponse.status()).toBe(200);
      await expect(deleteDialog).toBeHidden();
      await expect(renamedRow).toHaveCount(0);

      const remaining = await listTags(page, token);
      expect(remaining.some((item) => item.tag === initialTag || item.tag === renamedTag)).toBe(
        false,
      );
    } finally {
      await deleteTagBestEffort(page, token, initialTag);
      await deleteTagBestEffort(page, token, renamedTag);
    }
  });

  test('updating and deleting a bookmark with literal %20 matches the exact tag and missing % tags return 404 @scenario:bookmark-percent-escape-sequence', async ({
    page,
  }) => {
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const id = suffix();
    const initialTag = `plan a%20b ${id}`;
    const renamedTag = `plan c%25d ${id}`;
    const missingTag = `missing 50% ${id}`;

    try {
      await createTag(page, token, initialTag);

      const updated = await requestJson<TagRow>(page, {
        path: `/api/tags/${encodeURIComponent(initialTag)}`,
        token,
        method: 'PUT',
        body: { tag: renamedTag, description: 'literal escape' },
      });
      expect(updated.tag).toBe(renamedTag);

      const afterRename = await listTags(page, token);
      expect(afterRename.some((item) => item.tag === renamedTag)).toBe(true);
      expect(afterRename.some((item) => item.tag === initialTag)).toBe(false);

      const deleted = await requestJson<TagRow>(page, {
        path: `/api/tags/${encodeURIComponent(renamedTag)}`,
        token,
        method: 'DELETE',
      });
      expect(deleted.tag).toBe(renamedTag);

      const afterDelete = await listTags(page, token);
      expect(afterDelete.some((item) => item.tag === renamedTag)).toBe(false);

      const missingPut = await page.request.put(`/api/tags/${encodeURIComponent(missingTag)}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: { tag: 'unused' },
      });
      expect(missingPut.status()).toBe(404);

      const missingDelete = await page.request.delete(
        `/api/tags/${encodeURIComponent(missingTag)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(missingDelete.status()).toBe(404);
    } finally {
      await deleteTagBestEffort(page, token, initialTag);
      await deleteTagBestEffort(page, token, renamedTag);
    }
  });
});
