import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { UploadedFile } from './helpers';
import {
  fetchJson,
  uniqueName,
  requestJson,
  NEW_CHAT_PATH,
  getAccessToken,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  uploadViaUnifiedButton,
} from './helpers';
import { openBeside } from './scenarios/side-chat.helpers';
import { openAgentBuilder } from './agents.helpers';

const text = (name: string) => ({ name, mimeType: 'text/markdown', content: `# ${name}\n` });

/** The server finishes the first upload, but its answer stays out until `release`. */
async function holdAnswer(page: Page) {
  let stored = () => {};
  let release: (lost: boolean) => void = () => {};
  const recorded = new Promise<void>((resolve) => {
    stored = resolve;
  });
  const released = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(/\/api\/files$/, async (route) => {
    if (route.request().method() !== 'POST' || held) return route.fallback();
    held = true;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    stored();
    const lost = await released;
    /* After a cancel the page no longer waits for it. */
    await (lost ? route.abort('connectionreset') : route.fulfill({ response })).catch(() => {});
  });
  return { recorded, release };
}

const listed = async (page: Page, name: string) => {
  const files = await fetchJson<UploadedFile[]>(page, '/api/files', await getAccessToken(page));
  return files.filter((file) => file.filename === name).map((file) => file.file_id);
};

const remove = (page: Page) => page.getByRole('button', { name: 'Remove file', exact: true });

test.describe('canceled uploads', () => {
  test.setTimeout(90_000);

  test.beforeEach(async ({ page }) => {
    await page.goto(NEW_CHAT_PATH);
    await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  });

  test('leave no file behind, and the same file uploaded again stays', async ({ page }) => {
    const name = `${uniqueName('canceled')}.md`;
    const { recorded, release } = await holdAnswer(page);
    void uploadViaUnifiedButton(page, text(name)).catch(() => undefined);
    await recorded;
    const [first] = await listed(page, name);
    expect(first).toBeTruthy();

    await remove(page).click();
    await expect(page.getByTestId('composer-tray')).toHaveCount(0);
    const again = (await (await uploadViaUnifiedButton(page, text(name))).json()) as UploadedFile;
    release(false);

    await expect.poll(() => listed(page, name), { timeout: 30_000 }).toEqual([again.file_id]);
    await expect(
      page.getByTestId('composer-tray').getByRole('button', { name, exact: true }),
    ).toBeVisible();
  });

  test('leave no file behind in a chat that is open beside another', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { side } = await openBeside(page, 'canceled');
    const name = `${uniqueName('side')}.md`;
    const { recorded, release } = await holdAnswer(page);
    await side.getByRole('button', { name: 'Attach and tools', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await page
      .getByRole('dialog', { name: 'Attach and tools', exact: true })
      .getByRole('button', { name: /^(From local computer|Upload to provider)$/ })
      .click();
    const { content, ...file } = text(name);
    await (await chooser).setFiles({ ...file, buffer: Buffer.from(content) });
    await recorded;
    expect(await listed(page, name)).toHaveLength(1);

    await side.getByRole('button', { name: 'Remove file', exact: true }).click();
    release(false);
    await expect.poll(() => listed(page, name), { timeout: 30_000 }).toEqual([]);
  });

  test('keep the file when the connection was lost', async ({ page }) => {
    const name = `${uniqueName('lost')}.md`;
    const { recorded, release } = await holdAnswer(page);
    void uploadViaUnifiedButton(page, text(name)).catch(() => undefined);
    await recorded;
    const before = await listed(page, name);
    release(true);
    await expect(page.getByTestId('composer-tray')).toHaveCount(0);
    /* Longer than the first look at the files after a cancel. */
    await page.waitForTimeout(7_000);
    expect(await listed(page, name)).toEqual(before);
    expect(before).toHaveLength(1);
  });

  test('leave an agent neither the file nor its link', async ({ page }) => {
    const token = await getAccessToken(page);
    const name = `${uniqueName('agent')}.md`;
    const agent = await requestJson<{ id: string; name: string }>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: uniqueName('Canceled upload agent'),
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
        tools: ['file_search'],
      },
    });
    const linked = async () => {
      const { tool_resources } = await fetchJson<{
        tool_resources?: { file_search?: { file_ids?: string[] } };
      }>(page, `/api/agents/${agent.id}/expanded`, token);
      return tool_resources?.file_search?.file_ids ?? [];
    };
    try {
      await page.reload();
      const form = await openAgentBuilder(page);
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: agent.name }).click();
      await form.getByRole('button', { name: 'Configure', exact: true }).first().click();
      const dialog = page.getByRole('dialog');
      const { recorded, release } = await holdAnswer(page);
      const chooser = page.waitForEvent('filechooser');
      await dialog.getByRole('button', { name: /Upload for file search/i }).click();
      await (
        await chooser
      ).setFiles({
        name,
        mimeType: 'text/markdown',
        buffer: Buffer.from(text(name).content),
      });
      await recorded;
      expect(await linked()).toHaveLength(1);

      await remove(page).click();
      release(false);
      await expect.poll(() => listed(page, name), { timeout: 30_000 }).toEqual([]);
      await expect.poll(linked).toEqual([]);
    } finally {
      await requestJson(page, { path: `/api/agents/${agent.id}`, token, method: 'DELETE' });
    }
  });
});
