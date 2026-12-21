import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { approvalCards, collapseComposerApproval } from './approvals.helpers';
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
} from './helpers';

/**
 * Skill learning: a model edit to a skill is reviewed, applied automatically with an undo, or
 * queued as a suggestion, depending on the skill's learning mode and the conversation.
 */
test.describe.configure({ timeout: 120_000 });

const BEFORE = 'Created by the Playwright mock e2e suite';
const AFTER = 'Improved by the Playwright mock e2e suite';

type Mode = 'review' | 'automatic';
type SkillDetail = { _id: string; body: string };

const editPrompt = (name: string) => `E2E file edit request\nE2E_EDIT_SKILL_BODY:${name}`;
const editDone = (name: string) => `E2E file edit complete: ${name}`;

/** Skills a test seeded. The suite shares its user with later specs, whose tool picker lists
 *  every skill the user has, so each test deletes its own. */
const seeded: string[] = [];

async function seedSkill(page: Page, mode: Mode): Promise<{ id: string; name: string }> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  const token = await getAccessToken(page);
  const name = uniqueName('e2e-learning').toLowerCase();
  const skill = await requestJson<SkillDetail & { version: number }>(page, {
    path: '/api/skills',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Use this skill to verify skill learning in mock end-to-end tests.',
      body: `---\nname: ${name}\ndescription: Use this skill to verify skill learning in mock end-to-end tests.\n---\n\n# ${name}\n\n${BEFORE} to verify skill learning.`,
    },
  });
  seeded.push(skill._id);
  await requestJson<unknown>(page, {
    path: `/api/skills/${skill._id}`,
    token,
    method: 'PATCH',
    body: { learning: mode, expectedVersion: skill.version },
  });
  return { id: skill._id, name };
}

async function readSkill(page: Page, id: string): Promise<SkillDetail> {
  return requestJson<SkillDetail>(page, {
    path: `/api/skills/${id}`,
    token: await getAccessToken(page),
  });
}

async function startChat(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await enableSkills(page);
}

async function openSkillPage(page: Page, id: string) {
  await page.goto(`/skills/${id}`, { timeout: 10000 });
  return page.getByRole('dialog', { name: 'Edit skill', exact: true });
}

test.describe('skill learning', () => {
  test.afterEach(async ({ page }) => {
    const ids = seeded.splice(0);
    if (ids.length === 0) {
      return;
    }
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    const token = await getAccessToken(page);
    for (const id of ids) {
      await requestJson<unknown>(page, {
        path: `/api/skills/${encodeURIComponent(id)}`,
        token,
        method: 'DELETE',
      });
    }
  });

  test('review mode asks before an edit and records it in History @scenario:skill-history-actions', async ({
    page,
  }) => {
    const { id, name } = await seedSkill(page, 'review');
    await startChat(page);
    await sendMessage(page, editPrompt(name));

    const card = approvalCards(page).first();
    await expect(card).toBeVisible({ timeout: 30000 });
    await collapseComposerApproval(page);
    await expect(card.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Reject', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
    expect((await readSkill(page, id)).body).toContain(BEFORE);

    await card.getByRole('button', { name: 'Approve', exact: true }).click();
    await card.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(messagesView(page).getByText('Skill updated after review')).toBeVisible({
      timeout: 30000,
    });
    expect((await readSkill(page, id)).body).toContain(AFTER);

    const editor = await openSkillPage(page, id);
    await editor.getByRole('button', { name: 'History', exact: true }).click();
    const row = editor.getByRole('listitem').filter({ hasText: 'Agent edit' });
    await expect(row).toBeVisible();
    const undo = row.getByRole('button', { name: 'Undo last change' });
    const remove = row.getByRole('button', { name: /^Delete the revision/ });
    await expect(undo).toBeHidden();
    await expect(remove).toBeHidden();
    await row.getByRole('button', { name: /Agent edit/ }).click();
    await expect(undo).toBeVisible();
    await expect(remove).toBeVisible();
  });

  test('automatic mode applies an edit to a used skill and Undo restores it', async ({ page }) => {
    const { id, name } = await seedSkill(page, 'automatic');
    await startChat(page);
    await sendMessage(page, `E2E_INVOKE_SKILL:${name}`);
    await expect(
      messagesView(page).getByText(`E2E skill tool assertion passed: ${name}`),
    ).toBeVisible({
      timeout: 30000,
    });

    await sendMessage(page, editPrompt(name));
    await expect(messagesView(page).getByText(editDone(name))).toBeVisible({ timeout: 30000 });
    await expect(approvalCards(page)).toHaveCount(0);
    await expect(messagesView(page).getByText('Skill improved')).toBeVisible();
    expect((await readSkill(page, id)).body).toContain(AFTER);

    await messagesView(page).getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(messagesView(page).getByText('Change undone')).toBeVisible();
    expect((await readSkill(page, id)).body).toContain(BEFORE);
  });

  test('automatic mode queues an edit it cannot trust and the author approves it', async ({
    page,
  }) => {
    /** The skill was never used in this conversation, so the edit is held, not applied. */
    const { id, name } = await seedSkill(page, 'automatic');
    await startChat(page);
    await sendMessage(page, editPrompt(name));
    await expect(messagesView(page).getByText(editDone(name))).toBeVisible({ timeout: 30000 });
    await expect(approvalCards(page)).toHaveCount(0);
    await expect(messagesView(page).getByText('Change suggested for review')).toBeVisible();
    expect((await readSkill(page, id)).body).toContain(BEFORE);

    /** The chat card opens the skill, where the author decides on the suggestion. */
    await messagesView(page).getByRole('button', { name: 'Open skill', exact: true }).click();
    await page.getByRole('button', { name: /^Suggestions/ }).click();
    await page.getByRole('region', { name: 'Suggestions' }).locator('li button').first().click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(async () => (await readSkill(page, id)).body).toContain(AFTER);
  });

  test('a temporary chat cannot change a skill', async ({ page }) => {
    const { id, name } = await seedSkill(page, 'automatic');
    await startChat(page);
    await page.getByRole('button', { name: 'Temporary Chat', exact: true }).click();
    await sendMessage(page, editPrompt(name));
    /** The edit tool is withheld from a temporary chat, so the model cannot even attempt it. */
    await expect(messagesView(page).getByText(/edit_file was not advertised/)).toBeVisible({
      timeout: 30000,
    });
    await expect(approvalCards(page)).toHaveCount(0);
    expect((await readSkill(page, id)).body).toContain(BEFORE);
  });
});
