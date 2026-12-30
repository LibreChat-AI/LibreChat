import type {
  SlackWorkspace,
  AgentChannel,
  SlackWorkspaceRouteTarget,
} from 'librechat-data-provider';
import type { AgentDetail } from '../agents.helpers';
import { openAgentBuilder, uniqueAgentName, cleanupAgent } from '../agents.helpers';
import { MOCK_ENDPOINTS, getAccessToken, requestJson } from '../helpers';
import { appURL } from '../../../setup/authenticate';
import { expect, test } from '../fixtures';
import { openSidebar } from './sidebar';

test.use({ viewport: { width: 1280, height: 960 }, hasTouch: false, isMobile: false });

// Browser coverage of the real popup and OAuth settlement protocol. Slack and workspace
// HTTP responses are fixtures; database ownership and callback authorization have integration tests.
const SCENARIO = {
  light: '@scenario:slack-workspace-install-cancel-and-disconnect-light',
  dark: '@scenario:slack-workspace-install-cancel-and-disconnect-dark',
} as const;
const AGENT_SCENARIO = {
  light: '@scenario:slack-workspace-agent-setup-replacement-and-removal-light',
  dark: '@scenario:slack-workspace-agent-setup-replacement-and-removal-dark',
} as const;

for (const theme of ['light', 'dark'] as const) {
  test(`organization Slack installation, cancellation and disconnect (${theme}) ${SCENARIO[theme]}`, async ({
    page,
    context,
    baseURL,
  }) => {
    let workspaces: SlackWorkspace[] = [];
    let registered = false;
    let attempt = 0;
    let cancelled = 0;
    let disconnected = 0;
    let managers: Array<{ id: string; name: string; email: string }> = [];
    const manager = {
      id: '000000000000000000000002',
      name: 'Alex Morgan',
      email: 'alex@example.com',
    };
    const person = {
      ...manager,
      idOnTheSource: manager.id,
      type: 'user',
      source: 'local',
    };
    await page.route('**/api/permissions/search-principals**', (route) =>
      route.fulfill({ json: { query: 'alex', limit: 30, results: [person], count: 1 } }),
    );
    await page.route('**/api/permissions/slackBot/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/roles')) {
        await route.fulfill({
          json: [
            {
              accessRoleId: 'slackBot_manager',
              name: 'com_ui_slack_bot_role_manager',
              description: 'com_ui_slack_bot_role_manager_desc',
              permBits: 3,
            },
          ],
        });
        return;
      }
      if (route.request().method() === 'PUT') {
        expect(route.request().postDataJSON()).toMatchObject({
          revision: 'installed',
          updated: [{ id: manager.id, type: 'user', accessRoleId: 'slackBot_manager' }],
          removed: [],
        });
        managers = [manager];
        workspaces = workspaces.map((workspace) => ({
          ...workspace,
          revision: 'managers-updated',
        }));
        await route.fulfill({
          json: {
            message: 'Permissions updated successfully',
            revision: 'managers-updated',
            results: { principals: [] },
          },
        });
        return;
      }
      await route.fulfill({
        json: {
          resourceType: 'slackBot',
          resourceId: 'workspace-browser',
          revision: workspaces[0]?.revision,
          principals: managers.map(() => ({ ...person, accessRoleId: 'slackBot_manager' })),
          public: false,
        },
      });
    });
    await page.addInitScript((mode) => localStorage.setItem('color-theme', mode), theme);
    if (theme === 'light')
      await context.addInitScript(() =>
        Object.defineProperty(window, 'BroadcastChannel', { value: undefined, configurable: true }),
      );
    await context.route('https://slack.com/oauth/v2/authorize**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Slack OAuth test boundary</title>' }),
    );
    await page.route('**/api/channels/workspaces**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/apps')) {
        if (route.request().method() === 'PUT') {
          expect(route.request().postDataJSON()).toMatchObject({
            appId: 'A123',
            clientId: '123.456',
            clientSecret: 'test-client',
            signingSecret: 'test-signature',
          });
          registered = true;
          await route.fulfill({ json: { appId: 'A123', clientId: '123.456', revision: 'r1' } });
        } else
          await route.fulfill({
            json: {
              configured: true,
              canManage: true,
              apps: registered ? [{ appId: 'A123', clientId: '123.456', revision: 'r1' }] : [],
              setup: {
                redirectUri: 'https://chat.example/api/channels/workspaces/oauth/callback',
                eventsBaseUrl: 'https://gateway.example/slack/events',
                interactionsBaseUrl: 'https://gateway.example/slack/interactions',
                manifest: {
                  display_information: { name: 'LibreChat' },
                  features: {
                    bot_user: { display_name: 'librechat' },
                    app_home: {
                      messages_tab_enabled: true,
                      messages_tab_read_only_enabled: false,
                    },
                  },
                  oauth_config: {
                    redirect_urls: ['https://chat.example/api/channels/workspaces/oauth/callback'],
                    scopes: { bot: ['chat:write'] },
                  },
                  settings: {
                    socket_mode_enabled: false,
                    org_deploy_enabled: false,
                    token_rotation_enabled: false,
                  },
                },
              },
            },
          });
        return;
      }
      if (route.request().method() === 'GET' && url.pathname.endsWith('/workspace-browser')) {
        await route.fulfill({
          json: {
            configured: true,
            canManage: true,
            canShare: true,
            workspace: workspaces[0],
            gatewaySeen: true,
          },
        });
        return;
      }
      if (url.pathname.endsWith('/workspace-browser/routes')) {
        await route.fulfill({ json: { routes: [], agents: [] } });
        return;
      }
      if (url.pathname.endsWith('/workspace-browser/channels')) {
        await route.fulfill({ json: { channels: [] } });
        return;
      }
      if (url.pathname.endsWith('/workspace-browser/remove')) {
        expect(route.request().method()).toBe('POST');
        expect(route.request().postDataJSON()).toEqual({ revision: 'managers-updated' });
        workspaces = [];
        await route.fulfill({ status: 204 });
        return;
      }
      if (url.pathname.endsWith('/connect')) {
        expect(route.request().postDataJSON()).toMatchObject({ appId: 'A123' });
        attempt++;
        await route.fulfill({
          json: {
            url: `https://slack.com/oauth/v2/authorize?state=attempt-${attempt}`,
            flowId: `attempt-${attempt}`,
            expiresInSeconds: 600,
          },
        });
        return;
      }
      if (route.request().method() === 'DELETE') {
        if (url.pathname.includes('/attempts/')) cancelled++;
        else {
          expect(route.request().postDataJSON()).toEqual({ revision: 'managers-updated' });
          disconnected++;
          workspaces = workspaces.map((workspace) => ({ ...workspace, status: 'disconnected' }));
        }
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({
        json: { configured: true, canManage: true, workspaces },
      });
    });
    await page.goto('/c/new');
    await openSidebar(page);
    await page.getByTestId('nav-user').filter({ visible: true }).first().click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Integrations', exact: true }).click();
    const slackSection = settings.getByRole('region', { name: 'Slack', exact: true });
    await slackSection.getByRole('button', { name: 'Set up', exact: true }).click();
    // With no app saved yet, Manage Slack opens on the first of the four setup steps.
    const list = page.getByRole('dialog', { name: 'Slack', exact: true });
    await expect(list.getByRole('heading', { name: 'Create your Slack app' })).toBeVisible();
    await expect(list.getByRole('link', { name: /Create in Slack/ })).toHaveAttribute(
      'href',
      /api\.slack\.com\/apps\?new_app=1&manifest_json=/,
    );
    await list.getByRole('button', { name: 'I already have an app', exact: true }).click();
    await list.getByLabel('Slack app ID', { exact: true }).fill('A123');
    await list.getByLabel('Client ID', { exact: true }).fill('123.456');
    await list.getByLabel('Client secret', { exact: true }).fill('test-client');
    await list.getByLabel('Signing secret', { exact: true }).fill('test-signature');
    await list.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(list.getByRole('heading', { name: 'Check Slack connection' })).toBeVisible();
    await list.getByRole('button', { name: 'Still waiting?', exact: true }).click();
    await list.getByRole('button', { name: 'Continue without the check', exact: true }).click();
    const connectApp = list.getByRole('button', { name: 'Add to workspace', exact: true });
    const cancelledPopup = context.waitForEvent('page');
    await connectApp.click();
    const first = await cancelledPopup;
    await expect(first).toHaveURL(/slack\.com\/oauth\/v2\/authorize/);
    const connecting = page.getByRole('dialog', { name: 'Connecting to Slack…', exact: true });
    await connecting.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(connecting).not.toBeVisible();
    expect(cancelled).toBe(1);
    await expect(
      list.getByText('Slack installation was cancelled.', { exact: false }),
    ).toBeVisible();
    await first.close();
    const popupPromise = context.waitForEvent('page');
    await connectApp.click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL(/slack\.com\/oauth\/v2\/authorize/);
    workspaces = [
      {
        workspaceId: 'workspace-browser',
        appId: 'A123',
        teamId: 'T123',
        teamName: 'Example engineering',
        botUserId: 'U123',
        status: 'active',
        revision: 'installed',
        scopes: [],
      },
    ];
    await popup.goto(`${baseURL}/oauth/success?serverName=Slack&flow=attempt-2`);
    await expect(connecting).not.toBeVisible();
    // A finished connection goes on to the last step; leaving it there keeps the workspace.
    await expect(list.getByRole('heading', { name: 'Choose an agent' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(list).not.toBeVisible();
    await slackSection.getByRole('button', { name: 'Manage', exact: true }).click();
    const manageWorkspace = list.getByRole('button', {
      name: 'Manage Example engineering',
      exact: true,
    });
    await expect(manageWorkspace).toBeVisible();
    if (process.env.E2E_SLACK_WORKSPACES_VISUAL_PREFIX)
      await page.screenshot({
        animations: 'disabled',
        path: `${process.env.E2E_SLACK_WORKSPACES_VISUAL_PREFIX}-${theme}.png`,
      });
    await manageWorkspace.click();
    const workspacePanel = page.getByRole('dialog', { name: 'Example engineering', exact: true });
    await workspacePanel
      .getByRole('button', { name: 'Share Example engineering', exact: true })
      .click();
    const share = page.getByRole('dialog', { name: 'Share Example engineering', exact: true });
    await share.getByRole('combobox', { name: /^Search people/ }).fill('alex');
    await page.getByRole('option', { name: /Alex Morgan/ }).click();
    await expect(share.getByText('Can manage', { exact: true })).toBeVisible();
    if (process.env.E2E_SLACK_WORKSPACES_VISUAL_PREFIX)
      await page.screenshot({
        animations: 'disabled',
        path: `${process.env.E2E_SLACK_WORKSPACES_VISUAL_PREFIX}-managers-${theme}.png`,
      });
    await share.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => managers).toEqual([manager]);
    await page.keyboard.press('Escape');
    await expect(share).not.toBeVisible();
    await workspacePanel
      .getByRole('button', { name: 'Disconnect Example engineering (workspace-browser)' })
      .click();
    expect(disconnected).toBe(0);
    await page
      .getByRole('alertdialog', { name: 'Disconnect workspace?', exact: true })
      .getByRole('button', { name: 'Disconnect workspace', exact: true })
      .click();
    await expect(manageWorkspace).toBeVisible();
    expect(disconnected).toBe(1);
    await manageWorkspace.click();
    const remove = workspacePanel.getByRole('button', {
      name: 'Remove Example engineering (workspace-browser)',
      exact: true,
    });
    await remove.click();
    const removal = page.getByRole('alertdialog', { name: 'Remove workspace?', exact: true });
    await expect(removal.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(removal).not.toBeVisible();
    await expect(remove).toBeFocused();
    await remove.click();
    await expect(removal).toContainText('This does not uninstall the app from Slack.');
    if (process.env.E2E_SLACK_WORKSPACES_VISUAL_PREFIX)
      await page.screenshot({
        animations: 'disabled',
        path: `${process.env.E2E_SLACK_WORKSPACES_VISUAL_PREFIX}-remove-${theme}.png`,
      });
    await removal.getByRole('button', { name: 'Remove workspace', exact: true }).click();
    await expect(manageWorkspace).toHaveCount(0);
    await expect(list.getByRole('button', { name: 'Add workspace', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#prompt-textarea')).toBeVisible();
  });
}

// Exercises the production Agent Builder/connection components with a real saved agent.
// Installation/channel HTTP is the boundary fixture; storage and permissions have API tests.
for (const theme of ['light', 'dark'] as const) {
  test(`organization workspace agent setup, replacement and removal (${theme}) ${AGENT_SCENARIO[theme]}`, async ({
    page,
    baseURL,
  }) => {
    if (!baseURL) throw new Error('Workspace setup requires the app URL');
    await page.addInitScript((mode) => localStorage.setItem('color-theme', mode), theme);
    await page.route('**/api/endpoints', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.agents = { ...config.agents, channels: { enabled: true } };
      await route.fulfill({ response, json: config });
    });
    const workspace: SlackWorkspace = {
      canManageBot: true,
      workspaceId: 'workspace-browser',
      appId: 'A123',
      teamId: 'T123',
      teamName: 'Engineering',
      botUserId: 'U123',
      status: 'active',
      revision: 'installation-browser',
      scopes: [],
    };
    await page.route('**/api/channels/workspaces**', async (route) => {
      const detail = new URL(route.request().url()).pathname.endsWith('/workspace-browser');
      await route.fulfill({
        json: {
          configured: true,
          canManage: false,
          ...(detail ? { workspace } : { workspaces: [workspace] }),
        },
      });
    });
    await page.goto(appURL(baseURL, 'c/new'));
    const token = await getAccessToken(page);
    const userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id;
    const agent = await requestJson<AgentDetail>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        /** Unique per attempt, so an agent a timed-out attempt could not delete never makes the
         *  retry's picker ambiguous. */
        name: uniqueAgentName('Slack workspace assistant'),
        description: 'Workspace setup browser acceptance.',
        instructions: 'Keep this test deterministic.',
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
      },
    });
    let channels: AgentChannel[] = [];
    let routes: SlackWorkspaceRouteTarget[] = [];
    let occupied = true;
    let routeRevision: string | undefined = 'observed-other-agent';
    let assigned = false;
    let activations = 0,
      removed = 0,
      disabled = 0,
      deleted = 0;
    const channelId = 'workspace-channel-browser';
    await page.route(`**/api/agents/${agent.id}/channels**`, async (route) => {
      const request = route.request(),
        url = new URL(request.url()),
        method = request.method();
      if (url.pathname.endsWith('/workspace-connections')) {
        expect(request.postDataJSON()).toEqual({
          workspaceId: workspace.workspaceId,
          threadContext: 'everyone',
        });
        channels = [
          {
            channelId,
            agentId: agent.id,
            createdBy: userId,
            type: 'slack',
            credentialMode: 'per_user',
            workspaceId: workspace.workspaceId,
            status: 'pending_install',
            revision: 'pending-browser',
          },
        ];
        await route.fulfill({ status: 201, json: channels[0] });
        return;
      }
      if (url.pathname.endsWith('/workspace-routes')) {
        if (method === 'POST') {
          expect(request.postDataJSON()).toEqual({
            channelRevision: 'pending-browser',
            expectedRevision: 'observed-other-agent',
          });
          activations++;
          assigned = true;
          occupied = true;
          routeRevision = 'owned-route';
          routes = [{ revision: routeRevision }];
          channels = [{ ...channels[0], status: 'active', revision: 'active-browser' }];
          await route.fulfill({ json: channels[0] });
          return;
        }
        if (method === 'DELETE') {
          expect(request.postDataJSON()).toEqual({ expectedRevision: 'owned-route' });
          removed++;
          routes = [];
          assigned = false;
          occupied = false;
          routeRevision = undefined;
          await route.fulfill({ status: 204 });
          return;
        }
        await route.fulfill({
          json: url.searchParams.has('target')
            ? {
                canReplace: true,
                assignedAgentName: occupied ? 'Research Assistant' : undefined,
                occupied,
                assignedToThisChannel: assigned,
                revision: routeRevision,
              }
            : { routes },
        });
        return;
      }
      if (method === 'PATCH') {
        expect(request.postDataJSON()).toEqual({ status: 'disabled' });
        disabled++;
        channels = [{ ...channels[0], status: 'disabled', revision: 'disabled-browser' }];
        await route.fulfill({ json: channels[0] });
        return;
      }
      if (method === 'DELETE') {
        deleted++;
        channels = [];
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({ json: channels });
    });
    try {
      const form = await openAgentBuilder(page, { navigate: false });
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: agent.name!, exact: true }).click();
      await expect(form.getByLabel('Agent name')).toHaveValue(agent.name!);
      const add = form.getByRole('button', { name: 'Add channel', exact: true });
      await add.scrollIntoViewIfNeeded();
      await add.click();
      /** The library lists the channel kinds; Slack opens its own add dialog. */
      await page
        .getByRole('dialog', { name: 'Channels', exact: true })
        .getByRole('button', { name: /^Slack/ })
        .click();
      const picker = page.getByRole('dialog', { name: 'Add Slack channel', exact: true });
      const botPicker = picker.getByRole('combobox', { name: 'Slack bot', exact: true });
      await expect(botPicker).toBeVisible();
      if (process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX)
        await page.screenshot({
          animations: 'disabled',
          path: `${process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX}-choose-${theme}.png`,
        });
      await botPicker.click();
      await page.getByRole('option', { name: /Engineering.*A123/ }).click();
      await picker.getByRole('button', { name: 'Continue', exact: true }).click();
      const setup = page.getByRole('dialog', { name: 'Connect to Slack', exact: true });
      await expect(
        setup.getByRole('button', { name: 'Replace default agent', exact: true }),
      ).toBeEnabled();
      await expect(
        setup.getByRole('heading', { name: 'Current assignments', exact: true }),
      ).toHaveCount(0);
      await expect(
        setup.getByRole('button', { name: 'Delete connection', exact: true }),
      ).toHaveCount(0);
      await expect(setup.getByLabel('Bot token', { exact: true })).toHaveCount(0);
      if (process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX)
        await page.screenshot({
          animations: 'disabled',
          path: `${process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX}-target-${theme}.png`,
        });
      await setup.getByRole('button', { name: 'Replace default agent', exact: true }).click();
      const replacement = page.getByRole('alertdialog', {
        name: 'Replace Research Assistant?',
        exact: true,
      });
      expect(activations).toBe(0);
      if (process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX)
        await page.screenshot({
          animations: 'disabled',
          path: `${process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX}-replacement-${theme}.png`,
        });
      await replacement.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(replacement).toHaveCount(0);
      await expect(
        setup.getByRole('button', { name: 'Replace default agent', exact: true }),
      ).toBeFocused();
      await setup.getByRole('button', { name: 'Replace default agent', exact: true }).click();
      await replacement.getByRole('button', { name: 'Replace default agent', exact: true }).click();
      await expect(setup).toHaveCount(0);
      expect(activations).toBe(1);
      /** An active row names its state for screen readers only; the dot shows it. */
      await expect(form.getByText('Active', { exact: true })).toBeAttached();
      const row = form.getByRole('listitem').filter({ hasText: 'Engineering' });
      await row.hover();
      await row.getByRole('button', { name: 'Manage connection', exact: true }).click();
      const manage = page.getByRole('dialog', { name: 'Manage connection', exact: true });
      await expect(manage.getByRole('button', { name: 'Close', exact: true })).toHaveCount(1);
      await expect(manage.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
      await expect(
        manage.getByRole('heading', { name: 'Current assignments', exact: true }),
      ).toBeVisible();
      await expect(manage.getByRole('button', { name: 'Add assignment', exact: true })).toHaveCount(
        0,
      );
      await expect(
        manage.getByRole('group', { name: 'Where this bot uses this agent', exact: true }),
      ).toHaveCount(0);
      await expect(manage.getByRole('button', { name: 'Assign agent', exact: true })).toHaveCount(
        0,
      );
      if (process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX)
        await page.screenshot({
          animations: 'disabled',
          path: `${process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX}-active-${theme}.png`,
        });
      await manage.getByRole('button', { name: 'Remove', exact: true }).click();
      expect(removed).toBe(0);
      const removal = page.getByRole('alertdialog', { name: 'Remove assignment?', exact: true });
      if (process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX)
        await page.screenshot({
          animations: 'disabled',
          path: `${process.env.E2E_SHARED_WORKSPACE_VISUAL_PREFIX}-remove-${theme}.png`,
        });
      await removal.getByRole('button', { name: 'Remove assignment', exact: true }).click();
      await expect(manage.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0);
      await expect(
        manage.getByRole('heading', { name: 'Current assignments', exact: true }),
      ).toHaveCount(0);
      await expect(
        manage.getByRole('button', { name: 'Add assignment', exact: true }),
      ).toBeFocused();
      expect(removed).toBe(1);
      await manage.getByRole('button', { name: 'Disable', exact: true }).click();
      await expect(form.getByText('Disabled', { exact: true })).toBeVisible();
      expect(disabled).toBe(1);
      await row.hover();
      await row.getByRole('button', { name: 'Manage connection', exact: true }).click();
      await manage.getByRole('button', { name: 'Delete connection', exact: true }).click();
      expect(deleted).toBe(0);
      await page
        .getByRole('alertdialog', { name: 'Delete connection?', exact: true })
        .getByRole('button', { name: 'Delete connection', exact: true })
        .click();
      await expect(
        form.getByRole('button', { name: 'Manage connection', exact: true }),
      ).toHaveCount(0);
      expect(deleted).toBe(1);
      await expect(form.getByLabel('Agent name')).toHaveValue(agent.name!);
    } finally {
      await cleanupAgent(page, agent.id);
    }
  });
}
