import { ObjectId } from 'mongodb';
import { expect, test } from '../fixtures';
import { getE2EUser } from '../../../setup/user';
import { NEW_CHAT_PATH } from '../helpers';
import { withMongo } from '../db';
import { openMemoriesSettings } from './ui-scale.helpers';

const DIGIT_KEY = 'pull_request_feature_final_status_v2';
const LEGACY_KEY = 'legacy-agent-key';

async function deleteMemoryKeys(userEmail: string, keys: string[]): Promise<void> {
  await withMongo(async (db) => {
    const user = await db.collection('users').findOne({ email: userEmail });
    if (!user) {
      return;
    }
    await db.collection('memoryentries').deleteMany({
      userId: new ObjectId(user._id.toString()),
      key: { $in: keys },
    });
  });
}

async function seedRawMemory(userEmail: string, key: string, value: string): Promise<void> {
  await withMongo(async (db) => {
    const user = await db.collection('users').findOne({ email: userEmail });
    if (!user) {
      throw new Error(`E2E seed: user "${userEmail}" not found`);
    }
    await db.collection('memoryentries').insertOne({
      userId: new ObjectId(user._id.toString()),
      key,
      value,
      tokenCount: 8,
      updated_at: new Date(),
    });
  });
}

test.describe('memory key validation and editing', () => {
  test('a memory key with digits can be created, edited, and saved while invalid keys stay rejected @scenario:memory-key-digits-edit-and-save', async ({
    page,
  }) => {
    const { email, password } = getE2EUser();
    await deleteMemoryKeys(email, [DIGIT_KEY]);

    const loginRes = await page.request.post('/api/auth/login', { data: { email, password } });
    expect(loginRes.ok()).toBeTruthy();
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}` };

    try {
      const invalidRes = await page.request.post('/api/memories', {
        headers,
        data: { key: 'Invalid-Key!', value: 'Should fail' },
      });
      expect(invalidRes.status()).toBe(400);
      const invalidBody = (await invalidRes.json()) as { error?: string };
      expect(invalidBody.error).toContain('lowercase letters, numbers, and underscores');

      const createRes = await page.request.post('/api/memories', {
        headers,
        data: { key: DIGIT_KEY, value: 'Initial PR v2 status.' },
      });
      expect(createRes.status()).toBe(201);

      await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
      await openMemoriesSettings(page);

      const cardText = page.getByText(DIGIT_KEY, { exact: true }).first();
      await expect(cardText).toBeVisible({ timeout: 10_000 });
      await cardText.hover();

      const card = page.locator('.group').filter({ hasText: DIGIT_KEY }).first();
      await card.getByRole('button', { name: 'Edit' }).click();

      const dialog = page.getByRole('dialog', { name: 'Edit Memory' });
      await expect(dialog).toBeVisible();
      const keyInput = dialog.locator('#memory-key');
      const valueInput = dialog.locator('#memory-value');
      const saveButton = dialog.getByRole('button', { name: 'Save' });

      await expect(keyInput).toHaveValue(DIGIT_KEY);
      await expect(keyInput).toHaveAttribute('aria-invalid', 'false');
      await expect(saveButton).toBeEnabled();

      await valueInput.fill('Updated PR v2 status after review.');
      await saveButton.click();
      await expect(dialog).toBeHidden({ timeout: 10_000 });

      const listRes = await page.request.get('/api/memories', { headers });
      expect(listRes.status()).toBe(200);
      const list = (await listRes.json()) as { memories: Array<{ key: string; value: string }> };
      expect(list.memories).toContainEqual(
        expect.objectContaining({
          key: DIGIT_KEY,
          value: 'Updated PR v2 status after review.',
        }),
      );
    } finally {
      await deleteMemoryKeys(email, [DIGIT_KEY]);
    }
  });

  test('an existing legacy non-conforming key stays editable in the dialog without renaming @scenario:memory-key-legacy-stays-editable', async ({
    page,
  }) => {
    const { email, password } = getE2EUser();
    await deleteMemoryKeys(email, [LEGACY_KEY]);
    await seedRawMemory(email, LEGACY_KEY, 'Legacy value before edit.');

    const loginRes = await page.request.post('/api/auth/login', { data: { email, password } });
    expect(loginRes.ok()).toBeTruthy();
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}` };

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
      await openMemoriesSettings(page);

      const cardText = page.getByText(LEGACY_KEY, { exact: true }).first();
      await expect(cardText).toBeVisible({ timeout: 10_000 });
      await cardText.hover();

      const card = page.locator('.group').filter({ hasText: LEGACY_KEY }).first();
      await card.getByRole('button', { name: 'Edit' }).click();

      const dialog = page.getByRole('dialog', { name: 'Edit Memory' });
      await expect(dialog).toBeVisible();
      const keyInput = dialog.locator('#memory-key');
      const valueInput = dialog.locator('#memory-value');
      const saveButton = dialog.getByRole('button', { name: 'Save' });

      await expect(keyInput).toHaveValue(LEGACY_KEY);
      await expect(saveButton).toBeEnabled();

      // Renaming to another invalid key stays blocked
      await keyInput.fill('legacy-agent-key-2');
      await expect(saveButton).toBeDisabled();
      await expect(dialog.locator('#memory-key-message')).toContainText(
        'lowercase letters, numbers, and underscores',
      );

      // Restoring the original legacy key allows saving the updated value
      await keyInput.fill(LEGACY_KEY);
      await expect(saveButton).toBeEnabled();
      await valueInput.fill('Legacy value after edit.');
      await saveButton.click();
      await expect(dialog).toBeHidden({ timeout: 10_000 });

      const listRes = await page.request.get('/api/memories', { headers });
      expect(listRes.status()).toBe(200);
      const list = (await listRes.json()) as { memories: Array<{ key: string; value: string }> };
      expect(list.memories).toContainEqual(
        expect.objectContaining({
          key: LEGACY_KEY,
          value: 'Legacy value after edit.',
        }),
      );
    } finally {
      await deleteMemoryKeys(email, [LEGACY_KEY]);
    }
  });
});
