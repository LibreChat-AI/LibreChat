import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  enableSkills,
  getAccessToken,
  messagesView,
  requestJson,
  selectMockEndpoint,
  sendMessage,
  uniqueName,
} from '../helpers';

/**
 * A suggestion an agent queued is named by the short title the model gave the edit, with its date
 * under it; each edit has its own title. Its link back to the conversation shows
 * without hovering the row.
 */
test.describe.configure({ timeout: 120_000 });

const TITLE = 'Say improved instead of created';

async function seedSkill(page: Page): Promise<{ id: string; name: string }> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  const token = await getAccessToken(page);
  const name = uniqueName('e2e-titles').toLowerCase();
  const skill = await requestJson<{ _id: string; version: number }>(page, {
    path: '/api/skills',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Use this skill to verify skill suggestion titles in mock end-to-end tests.',
      body: `---\nname: ${name}\ndescription: Use this skill to verify skill suggestion titles in mock end-to-end tests.\n---\n\n# ${name}\n\nCreated by the Playwright mock e2e suite to verify suggestion titles.`,
    },
  });
  await requestJson<unknown>(page, {
    path: `/api/skills/${skill._id}`,
    token,
    method: 'PATCH',
    body: { learning: 'automatic', expectedVersion: skill.version },
  });
  return { id: skill._id, name };
}

/** An edit to a skill the chat never used is held, so it is queued as a suggestion. */
async function suggestEdit(page: Page, name: string, title?: string) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await enableSkills(page);
  const lines = ['E2E file edit request', `E2E_EDIT_SKILL_BODY:${name}`];
  if (title) {
    lines.push(`E2E_EDIT_SKILL_TITLE:${title}`);
  }
  await sendMessage(page, lines.join('\n'));
  await expect(messagesView(page).getByText('Change suggested for review')).toBeVisible({
    timeout: 30000,
  });
}

test('a suggestion is named by the title its edit gave, with the date underneath @scenario:skill-suggestion-named-by-its-title', async ({
  page,
}) => {
  const { id, name } = await seedSkill(page);
  try {
    await suggestEdit(page, name, TITLE);
    await suggestEdit(page, name);

    await page.goto(`/skills/${id}`, { timeout: 10000 });
    await page.getByRole('button', { name: /^Suggestions/ }).click();
    const region = page.getByRole('region', { name: 'Suggestions' });
    const rows = region.locator('li');
    await expect(rows).toHaveCount(2);

    const titled = rows.filter({ hasText: TITLE });
    const dated = rows.filter({ hasText: 'Update the opening sentence' });
    await expect(titled).toHaveCount(1);
    /** The titled row keeps its date, under the title. */
    await expect(titled.locator('time')).toHaveText(/\d{4}/);
    await expect(dated.locator('time')).toHaveText(/\d{4}/);

    /** The way back to the conversation shows at rest, not only under the pointer. */
    await page.mouse.move(0, 0);
    const link = titled.getByRole('link', { name: /Open the conversation/ });
    await expect(link).toBeVisible();
    await expect(link).toHaveCSS('opacity', '1');
  } finally {
    await requestJson<unknown>(page, {
      path: `/api/skills/${encodeURIComponent(id)}`,
      token: await getAccessToken(page),
      method: 'DELETE',
    });
  }
});
