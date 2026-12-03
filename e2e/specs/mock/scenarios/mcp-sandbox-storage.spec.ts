import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { SeedMessage } from '../db';
import {
  seedMessages,
  seedConversations,
  deleteConversations,
  deleteMessagesByConversation,
} from '../db';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

/**
 * MCP App Views run inside an opaque `srcdoc` iframe (`sandbox="allow-scripts allow-forms"`, no
 * `allow-same-origin`). Apps that read or write `document.cookie`, `localStorage`, or
 * `sessionStorage` without a `try/catch` guard must render cleanly using per-View in-memory
 * stand-ins rather than crashing with a `SecurityError`, while keeping the View opaque and
 * isolated from sibling Views.
 */

const NO_PARENT = '00000000-0000-0000-0000-000000000000';

const FIRST_APP_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>First App</title></head>
  <body>
    <main data-testid="app-output"></main>
    <script>
      var initialCookie = document.cookie;
      var initialLocal = window.localStorage.getItem('theme');
      var initialSession = window.sessionStorage.length;
      document.cookie = 'atl-ctx=jira-123; path=/';
      document.cookie = 'expired=1; max-age=0';
      window.localStorage.setItem('theme', 'dark');
      window.localStorage.direct = 'yes';
      window.sessionStorage.setItem('tab', 'first');
      var summary = [
        'origin=' + window.origin,
        'init=' + initialCookie + '|' + String(initialLocal) + '|' + initialSession,
        'cookie=' + document.cookie,
        'local=' + window.localStorage.getItem('theme') + ',' + window.localStorage.direct,
        'keys=' + Object.keys(window.localStorage).join(','),
        'session=' + window.sessionStorage.getItem('tab'),
      ].join(' ');
      document.querySelector('[data-testid="app-output"]').textContent = summary;
      parent.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 180 } },
        '*',
      );
    </script>
  </body>
</html>`;

const SECOND_APP_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Second App</title></head>
  <body>
    <main data-testid="app-output"></main>
    <script>
      var summary = [
        'origin=' + window.origin,
        'cookie=' + (document.cookie || 'empty'),
        'localKeys=' + Object.keys(window.localStorage).length,
        'sessionLen=' + window.sessionStorage.length,
      ].join(' ');
      document.querySelector('[data-testid="app-output"]').textContent = summary;
      parent.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 180 } },
        '*',
      );
    </script>
  </body>
</html>`;

function resolveCrossOriginSandboxUrl(hostOrigin: string): string {
  const url = new URL('/api/mcp/sandbox', hostOrigin);
  url.hostname = url.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return url.href;
}

async function enableRealSandboxForTest(page: Page, hostOrigin: string) {
  const sandboxUrl = resolveCrossOriginSandboxUrl(hostOrigin);

  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { mcpApps?: Record<string, unknown> };
    await route.fulfill({
      response,
      json: {
        ...config,
        mcpApps: {
          ...config.mcpApps,
          enabled: true,
          legacyHtmlEnabled: true,
          sandboxUrl,
        },
      },
    });
  });

  await page.route('**/api/mcp/app/validate', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true }),
    }),
  );

  // Serve the real `/api/mcp/sandbox` document and View CSP from the running server, allowing
  // framing by the test's host origin even when the default mock profile omits
  // `MCP_SANDBOX_FRAME_ANCESTORS`. Fetch via `hostOrigin` so the request reaches the bound
  // server address even when `localhost` and `127.0.0.1` bind different loopback families in CI.
  await page.route('**/api/mcp/sandbox**', async (route) => {
    const requestUrl = new URL(route.request().url());
    const serverUrl = new URL(requestUrl.pathname + requestUrl.search, hostOrigin).href;
    const response = await route.fetch({ url: serverUrl });
    const headers = { ...response.headers() };
    delete headers['x-frame-options'];
    headers['cross-origin-resource-policy'] = 'cross-origin';
    if (headers['content-security-policy']) {
      headers['content-security-policy'] = headers['content-security-policy'].replace(
        /frame-ancestors\s+'none'/gi,
        `frame-ancestors ${hostOrigin}`,
      );
    }
    await route.fulfill({
      status: response.status(),
      headers,
      body: await response.body(),
    });
  });
}

async function seedTwoAppsConversation() {
  const conversationId = randomUUID();
  const userMessageId = randomUUID();
  const messageId = randomUUID();
  const suffix = conversationId.slice(0, 8);
  const firstId = `first-${suffix}`;
  const secondId = `second-${suffix}`;

  const messages = [
    {
      messageId: userMessageId,
      parentMessageId: NO_PARENT,
      isCreatedByUser: true,
      sender: 'User',
      text: 'Open both Jira widgets.',
    },
    {
      messageId,
      parentMessageId: userMessageId,
      isCreatedByUser: false,
      sender: 'Assistant',
      text: '',
      content: [
        {
          type: 'tool_call',
          tool_call: {
            id: firstId,
            name: 'jira_widget_mcp_e2e-app',
            args: '{}',
            output: 'Rendered',
            progress: 1,
          },
        },
        {
          type: 'tool_call',
          tool_call: {
            id: secondId,
            name: 'jira_peer_mcp_e2e-app',
            args: '{}',
            output: 'Rendered',
            progress: 1,
          },
        },
        { type: 'text', text: 'Both widgets are ready.' },
      ],
      attachments: [
        {
          type: 'ui_resources',
          messageId,
          conversationId,
          toolCallId: firstId,
          ui_resources: [
            {
              uri: `ui://e2e-app/${firstId}`,
              mimeType: 'text/html;profile=mcp-app',
              text: FIRST_APP_HTML,
              toolName: 'jira_widget',
              serverName: 'e2e-app',
              serverBinding: 'e2e-binding',
            },
          ],
        },
        {
          type: 'ui_resources',
          messageId,
          conversationId,
          toolCallId: secondId,
          ui_resources: [
            {
              uri: `ui://e2e-app/${secondId}`,
              mimeType: 'text/html;profile=mcp-app',
              text: SECOND_APP_HTML,
              toolName: 'jira_peer',
              serverName: 'e2e-app',
              serverBinding: 'e2e-binding',
            },
          ],
        },
      ],
    },
  ] as SeedMessage[];

  await seedConversations(getE2EUser().email, [
    { conversationId, title: 'MCP Sandbox Storage Stand-ins', updatedAt: new Date() },
  ]);
  await seedMessages(getE2EUser().email, conversationId, messages);
  return { conversationId, messageId };
}

test.describe('MCP App opaque View storage and cookie stand-ins', () => {
  test('an unguarded MCP App renders inside the opaque sandbox iframe with isolated per-View storage and cookies @scenario:mcp-app-view-storage-standins', async ({
    page,
    baseURL,
  }) => {
    const hostOrigin = new URL(baseURL ?? 'http://127.0.0.1:3180').origin;
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(`${error.name}: ${error.message}`);
    });

    await enableRealSandboxForTest(page, hostOrigin);
    const { conversationId, messageId } = await seedTwoAppsConversation();

    try {
      await page.goto(`/c/${conversationId}`);

      const firstView = page.locator(`[id="${messageId}"] [data-mcp-app-view="jira_widget"]`);
      await firstView
        .getByRole('button', { name: 'Open app: jira_widget (1)', exact: true })
        .click();

      const firstOuter = page.locator('iframe[title="MCP App: jira_widget"]');
      await expect(firstOuter).toBeVisible();
      const firstInnerElement = firstOuter.contentFrame().locator('iframe');
      await expect(firstInnerElement).toHaveAttribute('sandbox', 'allow-scripts allow-forms');

      const firstOutput = firstInnerElement.contentFrame().getByTestId('app-output');
      await expect(firstOutput).toContainText(
        'origin=null init=|null|0 cookie=atl-ctx=jira-123 local=dark,yes keys=theme,direct session=first',
      );

      const secondView = page.locator(`[id="${messageId}"] [data-mcp-app-view="jira_peer"]`);
      await secondView
        .getByRole('button', { name: 'Open app: jira_peer (2)', exact: true })
        .click();

      const secondOuter = page.locator('iframe[title="MCP App: jira_peer"]');
      await expect(secondOuter).toBeVisible();
      const secondInnerElement = secondOuter.contentFrame().locator('iframe');
      await expect(secondInnerElement).toHaveAttribute('sandbox', 'allow-scripts allow-forms');

      const secondOutput = secondInnerElement.contentFrame().getByTestId('app-output');
      await expect(secondOutput).toContainText('origin=null cookie=empty localKeys=0 sessionLen=0');

      // Playwright's global `serviceWorkers: 'block'` init script touches `navigator.serviceWorker`
      // inside opaque frames; assert that no cookie or Web Storage errors occurred.
      expect(
        pageErrors.filter((message) => /cookie|localStorage|sessionStorage/i.test(message)),
      ).toEqual([]);
    } finally {
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }
  });
});
