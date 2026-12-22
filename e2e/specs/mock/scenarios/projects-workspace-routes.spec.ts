import type { Page } from '@playwright/test';
import { escapeRegExp, getAccessToken, uniqueName, NEW_CHAT_PATH } from '../helpers';
import { requestResult } from '../content-filters.helpers';
import { expect, test } from '../fixtures';

const created: Array<{ id: string; token: string }> = [];

async function createProject(page: Page): Promise<{ id: string; name: string }> {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const token = await getAccessToken(page);
  const name = uniqueName('E2E Moved Project');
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

test.describe('projects under /workspace', () => {
  test('old project links land on the workspace address with their id and query @scenario:projects-old-links-redirect', async ({
    page,
  }) => {
    const project = await createProject(page);

    await page.goto('/projects?new=1', { timeout: 15000 });
    await expect(page).toHaveURL(/\/workspace\/projects\?new=1$/);
    await expect(page.getByRole('dialog', { name: 'New project' })).toBeVisible();

    /* A cold load drops the hash before any route runs (the session refresh re-navigates
       to path and query), so the hash a redirect keeps is covered by Moved.spec.tsx. */
    await page.goto(`/projects/${project.id}?edit=1`, { timeout: 15000 });
    await expect(page).toHaveURL(
      new RegExp(`/workspace/projects/${escapeRegExp(project.id)}\\?edit=1$`),
    );
    await expect(page.getByRole('dialog', { name: 'Project settings' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(
      project.name,
    );
  });
});
