import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { MOCK_ENDPOINTS, getAccessToken, requestJson } from '../helpers';
import { expect, test } from '../fixtures';

test.use({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' });

test('recovers into Settings with the keyboard and manages an existing agent binding after reload @scenario:discord-builder-settings-handoff', async ({
  page,
}) => {
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const name = uniqueAgentName('Support fixture');
  const agent = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Support',
      instructions: 'Help.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      model_parameters: {},
    },
  });
  const id = agent.id;
  const applicationId = '123';
  const installationId = '842da913-f922-481c-b836-05d602562ccd';
  const revision = '12578f36-c33e-47dd-a63c-d4d10f155c94';
  const guild = {
    applicationId,
    installationId,
    revision,
    name: 'Engineering',
    guildId: '456',
    state: 'active',
  };
  let installed = false,
    bound = false,
    inspected = 0;

  try {
    await page.route(
      (url) => url.pathname === '/api/endpoints',
      async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.agents = {
          ...(json.agents ?? {}),
          channels: { enabled: true, discord: { enabled: true } },
        };
        await route.fulfill({ response, json });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/channels/workspaces',
      (r) => r.fulfill({ json: { configured: false, canManage: false, workspaces: [] } }),
    );
    await page.route('**/api/agents/' + id + '/channels', (r) => r.fulfill({ json: [] }));
    const app = {
      applicationId,
      revision,
      name: 'Support',
      botUserId: '55',
      publicKey: 'ab'.repeat(32),
    };
    await page.route('**/api/channels/discord/apps', (r) =>
      r.fulfill({
        json: { applications: installed ? [app] : [], setup: { oauthCallbackUrl: '/callback' } },
      }),
    );
    await page.route('**/api/channels/discord/guilds**', (r) =>
      r.fulfill({ json: { guilds: installed ? [guild] : [] } }),
    );
    await page.route('**/api/channels/discord/agents/*/bindings**', (r) =>
      r.fulfill({
        json: {
          bindings: bound
            ? [
                {
                  installationId,
                  applicationId,
                  externalChannelId: '789',
                  guildId: '456',
                  serverName: 'Engineering',
                  revision,
                },
              ]
            : [],
        },
      }),
    );
    await page.route(
      (url) => url.pathname === '/api/channels/discord/agents/' + id + '/binding',
      async (r) => {
        const method = r.request().method();
        if (method === 'GET') {
          inspected++;
          return r.fulfill({
            json: {
              assignedToThisAgent: bound,
              occupied: bound,
              revision: bound ? revision : undefined,
              inspection: {
                canAssign: true,
                applicationRevision: revision,
                installationRevision: revision,
              },
            },
          });
        }
        const change = r.request().postDataJSON();
        expect(change.externalChannelId).toBe('789');
        expect(change.installationId).toBe(installationId);
        if (method === 'DELETE') expect(change.expectedRevision).toBe(revision);
        bound = method === 'PUT';
        await r.fulfill({ json: { revision } });
      },
    );

    const openBuilder = async () => {
      const form = await openAgentBuilder(page, { navigate: false });
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name, exact: true }).click();
      await expect(form.getByLabel('Agent name')).toHaveValue(name);
      return form;
    };
    const openLibrary = async () => {
      const form = await openBuilder();
      const add = form.getByRole('button', { name: 'Add channel', exact: true });
      await add.scrollIntoViewIfNeeded();
      await expect(add).toBeEnabled();
      await add.click();
      return { add, library: page.getByRole('dialog', { name: 'Channels', exact: true }) };
    };

    await page.reload();
    if (process.env.CONSENT_BEFORE) {
      const { library } = await openLibrary();
      await expect(library).toBeVisible();
      await expect(library.getByRole('button', { name: /^Discord/ })).toHaveCount(0);
      await page.screenshot({
        path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-parent-builder.png',
      });
      return;
    }

    const show = async () => {
      const { add, library } = await openLibrary();
      await library.getByRole('button', { name: /^Discord/ }).click();
      return { add, dialog: page.getByRole('dialog', { name: 'Discord channels' }) };
    };

    const first = await show();
    const recovery = first.dialog.getByRole('button', { name: 'Open Discord settings' });
    await recovery.focus();
    await page.keyboard.press('Enter');
    const settings = page.getByRole('dialog', { name: /Settings/i });
    await expect(
      settings.getByRole('button', { name: 'Manage Discord applications' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(first.add).toBeFocused();
    installed = true;
    const { dialog } = await show();
    await expect(dialog.getByText('Engineering', { exact: true })).toBeVisible();
    const input = dialog.getByLabel('Discord channel link or ID');
    await input.fill('https://discord.com/channels/888/789');
    await expect(dialog.getByRole('button', { name: 'Assign', exact: true })).toBeDisabled();
    expect(inspected).toBe(0);
    await input.fill('https://discord.com/channels/456/789');
    await dialog.getByRole('button', { name: 'Assign', exact: true }).click();
    await expect(dialog.getByRole('button', { name: /Engineering.*789/ })).toBeVisible();
    await page.reload();
    const builder = await openBuilder();
    await builder.getByRole('button', { name: 'Manage Discord channels' }).click();
    const restored = page.getByRole('dialog', { name: 'Discord channels' });
    await expect(restored).toBeVisible();
    await restored.getByRole('button', { name: /Engineering.*789/ }).click();
    const remove = restored.getByRole('button', { name: 'Remove assignment' });
    await expect(remove).toBeEnabled();
    if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
      await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-builder.png' });
    await remove.click();
    const confirm = page.getByRole('alertdialog', { name: 'Remove assignment?', exact: true });
    await expect(confirm).toContainText('Engineering');
    await confirm.getByRole('button', { name: 'Remove assignment', exact: true }).click();
    await expect(restored.getByRole('button', { name: /Engineering.*789/ })).toHaveCount(0);
  } finally {
    await cleanupAgent(page, id);
  }
});
