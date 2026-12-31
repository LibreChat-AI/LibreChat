import type { Page } from '@playwright/test';
import type { Headers, Member } from './projects.helpers';
import {
  fetchJson,
  MOCK_ENDPOINTS,
  getAccessToken,
  messagesView,
  replyPrompt,
  replyText,
  requestJson,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';
import { login, cleanup, assignRole, uniqueName, signInMember } from './projects.helpers';
import { cleanupAgent, createAgent, uniqueAgentName } from '../agents.helpers';
import { getPrimaryE2EUser } from '../../../setup/users.mock';
import { deleteProjects } from '../db';
import { expect, test } from '../fixtures';

/**
 * An owner makes a member the owner of a shared project, with both of them signed in: what each
 * sees afterwards, what an answer that is being written does, and whether a schedule still runs.
 */

type Schedule = {
  id: string;
  enabled?: boolean;
  disabledReason?: string;
  runCount?: number;
  lastRun?: { status: string; conversationId?: string };
};

const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`;

type Choice = 'Stay as Editor' | 'Leave the project';

/** Opens the confirmation and answers what carries it out. */
async function prepareOwner(page: Page, project: string, member: Member, choice: Choice) {
  await page.getByRole('button', { name: `Share ${project}` }).click();
  await page
    .getByRole('dialog', { name: `Share ${project}` })
    .getByRole('listitem')
    .filter({ hasText: member.user.name })
    .locator('button[aria-haspopup="menu"]')
    .click();
  await page.getByRole('menuitem', { name: /Make owner/ }).click();
  const confirm = page.getByRole('dialog', { name: `Make ${member.user.name} the owner?` });
  await confirm.getByText(choice, { exact: true }).click();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  const again = page.getByRole('menuitem', { name: /Make owner/ });
  await expect(again).toBeFocused();
  await page.keyboard.press('Enter');
  await confirm.getByText(choice, { exact: true }).click();
  return async () => {
    await confirm.getByRole('button', { name: 'Make owner' }).click();
    await expect(page.getByText(`${member.user.name} is now the owner`).first()).toBeVisible();
  };
}

const makeOwner = async (...args: Parameters<typeof prepareOwner>) =>
  (await prepareOwner(...args))();

test.describe('handing a project over', () => {
  let admin: Headers;
  let olga: Member | undefined;
  let milo: Member | undefined;
  let roles: string[] = [];
  let projectId = '';
  let name = '';

  test.beforeEach(async ({ browser, playwright, baseURL }) => {
    const request = await playwright.request.newContext({ baseURL });
    admin = await login(request, getPrimaryE2EUser());
    olga = await signInMember(browser, baseURL ?? '', uniqueName('Olga'));
    milo = await signInMember(browser, baseURL ?? '', uniqueName('Milo'));
    const PROJECTS = { USE: true, CREATE: true, SHARE: true };
    roles = [
      await assignRole(request, admin, olga, {
        PROJECTS,
        AGENTS: { USE: true, CREATE: true },
        SCHEDULES: { USE: true, CREATE: true },
      }),
      await assignRole(request, admin, milo, { PROJECTS }),
    ];
    name = uniqueName('Relaunch');
    const headers = await login(request, olga.user);
    const created = await request.post('/api/projects', { headers, data: { name } });
    expect(created.status()).toBe(201);
    projectId = ((await created.json()) as { _id: string })._id;
    const shared = await request.put(`/api/permissions/project/${projectId}`, {
      headers,
      data: {
        updated: [
          { type: 'user', id: milo.id, name: milo.user.name, accessRoleId: 'project_viewer' },
        ],
        removed: [],
      },
    });
    expect(shared.ok(), await shared.text()).toBe(true);
    await request.dispose();
  });

  test.afterEach(async ({ playwright, baseURL }) => {
    await deleteProjects([projectId]);
    const requests = await Promise.all([
      playwright.request.newContext({ baseURL }),
      playwright.request.newContext({ baseURL }),
    ]);
    await cleanup(requests[0], admin, olga, []);
    await cleanup(requests[1], admin, milo, roles);
    olga = undefined;
    milo = undefined;
  });

  test('the new owner shares and deletes it, the old one stays as an editor @scenario:project-handover-stay', async () => {
    test.setTimeout(90_000);
    const [{ page: old }, { page: next }] = [olga!, milo!];
    await old.goto(projectPath(projectId));
    const second = await old.context().newPage();
    await second.goto(projectPath(projectId));
    await expect(second.getByRole('button', { name: `Share ${name}` })).toBeVisible();

    await makeOwner(old, name, milo!, 'Stay as Editor');
    await expect(old.getByText(`Shared by ${milo!.user.name} · Editor`)).toBeVisible();
    await expect(old.getByRole('button', { name: `Share ${name}` })).toHaveCount(0);

    /** A tab that was open before learns it from the first refusal. */
    await second.getByRole('button', { name: `Share ${name}` }).click();
    await expect(second.getByText(`Shared by ${milo!.user.name} · Editor`)).toBeVisible();
    await expect(second.getByRole('dialog')).toHaveCount(0);

    await next.goto(projectPath(projectId));
    await next.getByRole('button', { name: `Share ${name}` }).click();
    const share = next.getByRole('dialog', { name: `Share ${name}` });
    await expect(share.getByRole('listitem').filter({ hasText: olga!.user.name })).toContainText(
      'Editor',
    );
    await share.getByRole('button', { name: 'Close' }).click();

    const removed = await next.request.delete(`/api/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${await getAccessToken(next)}` },
    });
    expect(removed.ok()).toBe(true);
    await old.goto(projectPath(projectId));
    await expect(old.getByText('Project not found')).toBeVisible();
  });

  test('deleting an account says that shared projects go with it @scenario:project-handover-account', async () => {
    const { page } = olga!;
    await page.goto('/c/new');
    await page.getByTestId('nav-user').click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await page.getByRole('dialog').getByText('Account', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Delete account' }).click();
    const dialog = page.getByRole('dialog', { name: /Delete account/ });
    await expect(dialog.getByText(/A project you share with others will be deleted/)).toBeVisible();
  });

  test('an answer that is being written finishes, and its chat leaves with its author @scenario:project-handover-running', async () => {
    test.setTimeout(120_000);
    const { page } = olga!;
    const other = await page.context().newPage();
    await other.goto(projectPath(projectId));
    const handOver = await prepareOwner(other, name, milo!, 'Leave the project');
    const token = await getAccessToken(page);

    await page.goto(`/c/new?projectId=${projectId}`);
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const label = uniqueName('handover');
    const answer = messagesView(page).getByText(`E2E slow counted reply ${label}`);
    await sendMessage(page, `E2E_SLOW_COUNTED_REPLY:${label}`);
    await expect(page).toHaveURL(/\/c\/(?!new)/);
    const conversationId = new URL(page.url()).pathname.split('/c/')[1];
    const filed = () =>
      fetchJson<{ chatProjectId?: string | null }>(page, `/api/convos/${conversationId}`, token);
    await expect(answer).toBeVisible();
    await handOver();
    /** It happened while the answer was still being written. */
    await expect(answer).not.toContainText('chunk-159', { timeout: 1 });
    await expect(other).toHaveURL(/\/projects$/);

    await expect(answer).toContainText('chunk-159', { timeout: 60_000 });
    expect((await filed()).chatProjectId ?? null).toBeNull();

    await page.reload();
    await expect(answer).toContainText('chunk-159');
    await sendMessage(page, replyPrompt(label));
    await expect(messagesView(page)).toContainText(replyText(label), { timeout: 30_000 });
  });

  test('a schedule goes on for an editor and stops for somebody who left @scenario:project-handover-schedule', async () => {
    test.setTimeout(150_000);
    const { page } = olga!;
    const token = await getAccessToken(page);
    const agent = await createAgent(page, token, uniqueAgentName('E2E Handover'));
    try {
      const label = uniqueName('scheduled');
      const { id } = await requestJson<Schedule>(page, {
        path: '/api/schedules',
        token,
        method: 'POST',
        body: {
          name: label,
          prompt: replyPrompt(label),
          agent_id: agent.id,
          cadence: { frequency: 'daily', hour: 8, minute: 0 },
          timezone: 'America/New_York',
          target: 'new',
          enabled: true,
          chatProjectId: projectId,
          clientRequestId: label,
        },
      });
      const read = async () =>
        (await fetchJson<{ schedules: Schedule[] }>(page, '/api/schedules', token)).schedules.find(
          (schedule) => schedule.id === id,
        );
      const run = () =>
        page.request.post(`/api/schedules/${id}/run`, {
          headers: { Authorization: `Bearer ${token}` },
        });

      await page.goto(projectPath(projectId));
      await makeOwner(page, name, milo!, 'Stay as Editor');
      expect((await run()).ok()).toBe(true);
      await expect
        .poll(async () => (await read())?.lastRun?.status, { timeout: 60_000 })
        .toBe('success');
      const conversationId = (await read())?.lastRun?.conversationId;
      const chat = await fetchJson<{ chatProjectId?: string }>(
        page,
        `/api/convos/${conversationId}`,
        token,
      );
      expect(chat.chatProjectId).toBe(projectId);

      /** Back to the first owner, who hands it over once more and leaves. */
      await milo!.page.goto(projectPath(projectId));
      await makeOwner(milo!.page, name, olga!, 'Stay as Editor');
      await page.goto(projectPath(projectId));
      await makeOwner(page, name, milo!, 'Leave the project');
      await run();
      await expect
        .poll(read, { timeout: 30_000 })
        .toMatchObject({ enabled: false, disabledReason: 'project_deleted', runCount: 1 });
    } finally {
      await cleanupAgent(page, agent.id);
    }
  });
});
