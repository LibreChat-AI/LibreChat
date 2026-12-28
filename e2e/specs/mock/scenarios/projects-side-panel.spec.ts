import type { Page } from '@playwright/test';
import { getAccessToken, uniqueName, NEW_CHAT_PATH } from '../helpers';
import { requestResult } from '../content-filters.helpers';
import { expect, test } from '../fixtures';

/** The rail exists only beside the chat on a wide screen. */
test.use({ viewport: { width: 1280, height: 800 } });

const created: Array<{ id: string; token: string }> = [];

async function createProject(page: Page, token: string): Promise<{ id: string; name: string }> {
  const name = uniqueName('E2E Panel Project');
  const result = await requestResult(page.request, {
    path: '/api/projects',
    token,
    method: 'POST',
    data: { name },
  });
  expect(result.status, result.text).toBe(201);
  const body = result.body as { _id?: string; id?: string };
  const id = (body._id ?? body.id) as string;
  expect(id).toBeTruthy();
  created.push({ id, token });
  return { id, name };
}

test.afterEach(async ({ page }) => {
  for (const project of created.splice(0)) {
    try {
      await page.request.delete(`/api/projects/${encodeURIComponent(project.id)}`, {
        headers: { Authorization: `Bearer ${project.token}` },
      });
    } catch {
      // Names are unique per test, so a missed cleanup cannot collide.
    }
  }
});

test.describe('projects side panel', () => {
  test('the Projects panel lists projects beside the chat and opens one @scenario:projects-side-panel-opens-project', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await page.evaluate(() => localStorage.setItem('sidebarPresentation', '"panel"'));
    const token = await getAccessToken(page);
    const project = await createProject(page, token);
    await page.reload();

    await page.getByTestId('nav-panel-projects').click();
    const panel = page.getByRole('region', { name: 'Projects', exact: true });
    await expect(panel.getByRole('textbox', { name: 'Search projects' })).toBeVisible();

    await panel.getByRole('textbox', { name: 'Search projects' }).fill(project.name);
    const row = panel.getByRole('link', { name: project.name, exact: true });
    const chat = page.url();
    await row.click();

    const detail = page.getByRole('region', { name: project.name, exact: true });
    await expect(detail.getByRole('heading', { name: project.name, exact: true })).toBeVisible();
    await expect(detail.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
    await expect(page).toHaveURL(chat);

    await detail.getByRole('button', { name: 'All projects' }).click();
    await expect(panel.getByRole('textbox', { name: 'Search projects' })).toHaveValue(project.name);
    await expect(row).toBeVisible();
    await expect(page).toHaveURL(chat);
  });
});
