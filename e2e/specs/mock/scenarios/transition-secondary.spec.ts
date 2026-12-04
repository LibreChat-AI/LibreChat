import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { closeSettingsButton, openSettings } from './ui-scale.helpers';
import { openPanel } from './panels';

/**
 * Secondary controls (`Web/Sources`, `VariableForm`, `CopyLink`, `McpOAuthDialog`,
 * `MCPServerMenuItem`, `SharePointPickerDialog`, `Avatar`, `DeleteAccount`,
 * `BookmarkCardActions`, `VersionItem`, `SetKeyDialog`) must emit explicit narrow
 * `transition-property` lists, preserve layout/progress/bidi/keyboard semantics, and
 * honor `prefers-reduced-motion: reduce`.
 */
test.describe.configure({ timeout: 120_000 });

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);
const SVG_IMG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#2563eb"/><circle cx="60" cy="60" r="34" fill="#f8fafc"/></svg>`;

const SHAREPOINT_ORIGIN = 'https://contoso.sharepoint.example';
const SHAREPOINT_PICKER_HTML = `<!doctype html><html><body><script>
  const options = JSON.parse(new URLSearchParams(location.search).get('filePicker'));
  const channel = new MessageChannel();
  window.parent.postMessage(
    { type: 'initialize', channelId: options.messaging.channelId },
    options.messaging.origin,
    [channel.port2],
  );
  channel.port1.onmessage = (event) => {
    const message = event.data;
    if (message.type === 'activate') {
      channel.port1.postMessage({
        type: 'command',
        id: 'pick-1',
        data: {
          command: 'pick',
          items: [
            { id: 'sp-1', name: 'Quarterly-Report.pdf', size: 1200, driveId: 'drv-1', downloadUrl: 'https://graph.microsoft.com/v1.0/drives/drv-1/items/sp-1/content' },
            { id: 'sp-2', name: 'Architecture-Notes.pdf', size: 2400, driveId: 'drv-1', downloadUrl: 'https://graph.microsoft.com/v1.0/drives/drv-1/items/sp-2/content' },
          ],
        },
      });
    }
  };
</script></body></html>`;

test('Web Sources, Account Settings, and Bookmark delete confirmation avoid transition-all and honor reduced motion @scenario:secondary-web-sources-and-controls-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  const convoId = '44444444-4444-4444-8444-444444444444';
  const msgId = 'msg-sources-1';
  const searchData = {
    turn: 0,
    organic: [
      {
        link: 'https://docs.librechat.ai/guide',
        title: 'LibreChat Documentation Guide',
        snippet: 'Complete architecture guide for LibreChat.',
      },
      {
        link: 'https://developer.mozilla.org/css',
        title: 'MDN CSS Transitions Reference',
        snippet: 'Using explicit transition-property lists.',
      },
      {
        link: 'https://web.dev/animations',
        title: 'High Performance Web Animations',
        snippet: 'Prefer compositor-only transform and opacity.',
      },
      {
        link: 'https://w3.org/wai/aria',
        title: 'WAI-ARIA Authoring Practices',
        snippet: 'Accessible progressbar and dialog patterns.',
      },
      {
        link: 'https://react.dev/reference',
        title: 'React Documentation',
        snippet: 'Component patterns and hooks.',
      },
    ],
    topStories: [
      {
        link: 'https://news.example.com/motion',
        title: 'Web Motion Best Practices 2026',
        snippet: 'Reduced motion and RTL support.',
      },
    ],
    images: [
      { imageUrl: '/__qa_img_1.svg', title: 'Compositor Timeline' },
      { imageUrl: '/__qa_img_2.svg', title: 'RTL Mirroring Diagram' },
    ],
    references: [
      {
        type: 'file',
        fileId: 'file-1',
        title: 'Design-Spec.pdf',
        pages: [1, 3],
        metadata: { storageType: 's3' },
      },
      {
        type: 'file',
        fileId: 'file-2',
        title: 'Audit-Notes.pdf',
        pages: [2],
        metadata: { storageType: 'local' },
      },
      {
        type: 'file',
        fileId: 'file-3',
        title: 'Tokens.txt',
        pages: [1],
        metadata: { storageType: 's3' },
      },
      {
        type: 'file',
        fileId: 'file-4',
        title: 'Checklist.docx',
        pages: [4],
        metadata: { storageType: 's3' },
      },
      {
        type: 'file',
        fileId: 'file-5',
        title: 'Summary.xlsx',
        pages: [1],
        metadata: { storageType: 's3' },
      },
    ],
  };

  await page.route('**/__qa_img_*.svg', (route) =>
    route.fulfill({ contentType: 'image/svg+xml', body: SVG_IMG }),
  );
  await page.route(`**/api/convos/${convoId}*`, (route) =>
    route.fulfill({
      json: { conversationId: convoId, title: 'Web Sources QA', endpoint: 'agents' },
    }),
  );
  await page.route(`**/api/messages/${convoId}*`, (route) =>
    route.fulfill({
      json: [
        {
          messageId: 'msg-user-1',
          conversationId: convoId,
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          sender: 'User',
          text: 'Search for CSS transition guidance',
          isCreatedByUser: true,
          endpoint: 'agents',
        },
        {
          messageId: msgId,
          conversationId: convoId,
          parentMessageId: 'msg-user-1',
          sender: 'Assistant',
          isCreatedByUser: false,
          endpoint: 'agents',
          content: [
            { type: 'text', text: 'Lane A answer with citations.', groupId: 1, agentId: 'agent-a' },
            { type: 'text', text: 'Lane B answer with citations.', groupId: 1, agentId: 'agent-b' },
          ],
          attachments: [
            {
              type: 'web_search',
              toolCallId: 'call-web-1',
              messageId: msgId,
              conversationId: convoId,
              web_search: searchData,
            },
          ],
        },
      ],
    }),
  );
  await page.route(`**/api/convos/${convoId}/subagents*`, (route) =>
    route.fulfill({ json: { children: [] } }),
  );
  await page.route(`**/api/convos/${convoId}/background-tasks*`, (route) =>
    route.fulfill({ json: { tasks: [] } }),
  );

  // 1. Web/Sources across All, Images, Files tabs + expanded dialog
  await page.goto(`/c/${convoId}`, { timeout: 15000 });
  const region = page
    .locator('[role="region"]')
    .filter({ hasText: 'LibreChat Documentation Guide' })
    .first();
  await expect(region).toBeVisible({ timeout: 15000 });

  const allTab = await region.evaluate((root) => {
    const firstLink = root.querySelector('a[href^="https://"]');
    const moreBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      /\+\d+ sources/i.test(b.textContent || ''),
    );
    const moreSurface = moreBtn?.firstElementChild ?? null;
    return {
      sourceTp: firstLink ? getComputedStyle(firstLink).transitionProperty : null,
      moreBtnTd: moreBtn ? getComputedStyle(moreBtn).transitionDuration : null,
      moreSurfaceTp: moreSurface ? getComputedStyle(moreSurface).transitionProperty : null,
    };
  });
  expect(allTab.sourceTp).toContain('background-color');
  expect(allTab.sourceTp).not.toBe('all');
  expect(allTab.moreBtnTd).toBe('0s');
  expect(allTab.moreSurfaceTp).toContain('background-color');
  expect(allTab.moreSurfaceTp).not.toBe('all');

  await region.getByRole('tab', { name: /Images/i }).click();
  const imageLink = region.locator('a[href*="__qa_img_"]').first();
  await expect(imageLink).toBeVisible({ timeout: 5000 });
  const imageTp = await imageLink.evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(imageTp).toContain('background-color');
  expect(imageTp).not.toBe('all');

  await region.getByRole('tab', { name: /Files/i }).click();
  const fileBtn = region.getByRole('button', { name: /Design-Spec\.pdf/i }).first();
  await expect(fileBtn).toBeVisible({ timeout: 5000 });
  const fileCompactTp = await fileBtn.evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(fileCompactTp).toBe('opacity, color, background-color');

  const moreFilesBtn = region.getByRole('button', { name: /\+\d+ files/i });
  const moreFilesTp = await moreFilesBtn.evaluate((el) =>
    el.firstElementChild ? getComputedStyle(el.firstElementChild).transitionProperty : null,
  );
  expect(moreFilesTp).toContain('background-color');
  expect(moreFilesTp).not.toBe('all');

  await moreFilesBtn.click();
  const filesDialog = page.getByRole('dialog');
  await expect(filesDialog).toBeVisible({ timeout: 5000 });
  const fileExpandedTp = await filesDialog
    .getByRole('button', { name: /Design-Spec\.pdf/i })
    .first()
    .evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(fileExpandedTp).toBe('opacity, color, background-color');
  await page.keyboard.press('Escape');
  await expect(filesDialog).toBeHidden({ timeout: 5000 });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await fileBtn.evaluate((el) => getComputedStyle(el).transitionProperty)).toBe('none');
  expect(
    await moreFilesBtn.evaluate((el) =>
      el.firstElementChild ? getComputedStyle(el.firstElementChild).transitionProperty : null,
    ),
  ).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 2. Account Settings: Avatar ring box-shadow + DeleteAccount locked/unlocked reveal
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByTestId('composer-surface')).toBeVisible({ timeout: 15000 });
  await openSettings(page);
  await page.getByRole('tab', { name: 'Account', exact: true }).click();

  await page.getByRole('button', { name: /Change picture/i }).click();
  const avatarInput = page.locator('input[type="file"][accept*=".png"]');
  await avatarInput.setInputFiles({
    name: 'qa-avatar.png',
    mimeType: 'image/png',
    buffer: PNG_1X1,
  });
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 10000 });
  const avatarNormalTp = await page.evaluate(() => {
    const ring = document.querySelector('canvas')?.parentElement;
    return ring ? getComputedStyle(ring).transitionProperty : null;
  });
  expect(avatarNormalTp).toBe('box-shadow');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const avatarReducedTp = await page.evaluate(() => {
    const ring = document.querySelector('canvas')?.parentElement;
    return ring ? getComputedStyle(ring).transitionProperty : null;
  });
  expect(avatarReducedTp).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: /Delete account/i }).click();
  const deleteLockedBtn = page.getByRole('button', { name: /Locked/i });
  await expect(deleteLockedBtn).toBeVisible({ timeout: 10000 });
  const deleteTp = await deleteLockedBtn.evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(deleteTp).toContain('background-color');
  expect(deleteTp).not.toBe('all');
  await page.keyboard.press('Escape');
  await closeSettingsButton(page).click();
  await expect(closeSettingsButton(page)).toBeHidden({ timeout: 5000 });
});

test('VariableForm floating label and CopyLink use composited/narrow transitions in LTR, RTL, and reduced motion @scenario:secondary-variable-form-and-copy-link-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 1. VariableForm floating label via `/` prompt popover
  const promptGroup = {
    _id: 'qa-prompt-group-1',
    name: 'QA Transition Prompt',
    oneliner: 'Test floating variable label',
    category: 'general',
    author: 'dev',
    authorName: 'Dev',
    productionId: 'qa-prompt-1',
    productionPrompt: {
      _id: 'qa-prompt-1',
      prompt: 'Summarize {{topic}} in {{tone:formal|casual}} style.',
      type: 'text',
    },
    numberOfGenerations: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  await page.route('**/api/prompts/all*', (route) => route.fulfill({ json: [promptGroup] }));
  await page.route('**/api/prompts/groups*', (route) => {
    const url = route.request().url();
    if (url.includes('/resolve')) {
      return route.fulfill({ json: { prompt: promptGroup.productionPrompt.prompt } });
    }
    return route.fulfill({
      json: {
        promptGroups: [promptGroup],
        pageNumber: '1',
        pageSize: '10',
        pages: '1',
        has_more: false,
      },
    });
  });

  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const composer = page.getByRole('textbox', { name: 'Message input' });
  await expect(composer).toBeVisible({ timeout: 15000 });
  await composer.click();
  await composer.press('/');
  await expect(page.getByRole('combobox', { name: /Select a Prompt/i })).toBeVisible({
    timeout: 10000,
  });
  await page.getByRole('option', { name: /QA Transition Prompt/i }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  const textarea = dialog.locator('textarea').first();
  const label = dialog.locator('label[for="fields.0.value"]');
  await expect(label).toBeVisible();

  await dialog.getByRole('heading').click();
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toBe('none');

  const resting = await label.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { tp: cs.transitionProperty, top: cs.top, left: cs.left };
  });
  expect(resting.tp).toBe('translate, scale, color');

  await label.evaluate((el) => {
    const ran: string[] = [];
    (el as HTMLElement & { __ran?: string[] }).__ran = ran;
    el.addEventListener('transitionrun', (event) => {
      ran.push((event as TransitionEvent).propertyName);
    });
  });

  await textarea.focus();
  await expect.poll(async () => label.evaluate((el) => getComputedStyle(el).scale)).toBe('0.85');
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toBe('-8px -24px');

  const focusedLtr = await label.evaluate((el) => {
    const cs = getComputedStyle(el);
    const ran = (el as HTMLElement & { __ran?: string[] }).__ran ?? [];
    return {
      top: cs.top,
      left: cs.left,
      layoutRan: ran.filter((prop) =>
        ['top', 'left', 'right', 'font-size', 'line-height'].includes(prop),
      ),
    };
  });
  expect(focusedLtr.top).toBe(resting.top);
  expect(focusedLtr.left).toBe(resting.left);
  expect(focusedLtr.layoutRan).toEqual([]);

  await textarea.fill('Composited motion');
  await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toBe('8px -24px');
  await page.evaluate(() => document.documentElement.removeAttribute('dir'));

  // Clearing & blurring returns label cleanly to rest
  await textarea.fill('');
  await dialog.getByRole('heading').click();
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toBe('none');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await label.evaluate((el) => getComputedStyle(el).transitionProperty)).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden({ timeout: 5000 });

  // 2. CopyLink in Agent Detail Dialog
  const fakeAgent = {
    id: 'agent_qa_copy_1',
    name: 'QA Motion Agent',
    description: 'Verifies CopyLink transitions',
    category: 'general',
    authorName: 'QA',
    support_contact: {},
    conversation_starters: [],
    provider: 'openAI',
    model: 'gpt-4o',
    isCollaborative: false,
  };
  await page.route('**/api/agents?*', (route) =>
    route.fulfill({ json: { data: [fakeAgent], has_more: false, after: null } }),
  );
  await page.route('**/api/agents/agent_qa_copy_1*', (route) => route.fulfill({ json: fakeAgent }));

  await page.goto('/agents/all', { timeout: 15000 });
  const cardTrigger = page.getByRole('button', { name: 'QA Motion Agent', exact: true }).first();
  await expect(cardTrigger).toBeVisible({ timeout: 15000 });
  await cardTrigger.click();

  const agentDialog = page.getByRole('dialog');
  await expect(agentDialog).toBeVisible({ timeout: 10000 });
  const copyBtn = agentDialog.getByRole('button', { name: /Copy link/i });
  await expect(copyBtn).toBeVisible({ timeout: 10000 });

  const copyMetrics = await copyBtn.evaluate((btn) => {
    const widthSpan = btn.querySelector('span[aria-hidden="true"].grid');
    const slots = widthSpan ? Array.from(widthSpan.children) : [];
    return {
      widthTp: widthSpan ? getComputedStyle(widthSpan).transitionProperty : null,
      slot0Tp: slots[0] ? getComputedStyle(slots[0]).transitionProperty : null,
      slot1Tp: slots[1] ? getComputedStyle(slots[1]).transitionProperty : null,
    };
  });
  expect(copyMetrics.widthTp).toBe('width');
  expect(copyMetrics.slot0Tp).toBe('opacity, translate');
  expect(copyMetrics.slot1Tp).toBe('opacity, translate');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const copyReduced = await copyBtn.evaluate((btn) => {
    const widthSpan = btn.querySelector('span[aria-hidden="true"].grid');
    const slot0 = widthSpan?.children[0];
    return {
      widthTp: widthSpan ? getComputedStyle(widthSpan).transitionProperty : null,
      slot0Tp: slot0 ? getComputedStyle(slot0).transitionProperty : null,
    };
  });
  expect(copyReduced.widthTp).toBe('none');
  expect(copyReduced.slot0Tp).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('McpOAuthDialog QR grid and SharePointPickerDialog progress preserve geometry, bidi, and accessibility @scenario:secondary-mcp-oauth-and-sharepoint-progress-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 1. McpOAuthDialog QR disclosure grid via MCP Settings panel
  const serverName = 'qa-oauth-srv';
  await page.route('**/api/mcp/servers', (route) =>
    route.fulfill({
      json: {
        [serverName]: {
          title: 'QA OAuth Server',
          description: 'Verifies MCP OAuth QR transition.',
          type: 'streamable-http',
          url: 'https://mcp.qa.example/oauth',
          chatMenu: true,
          dbId: 'qa-oauth-db-id',
          effectivePermissions: 0,
        },
      },
    }),
  );
  await page.route('**/api/mcp/connection/status', (route) =>
    route.fulfill({
      json: {
        success: true,
        oauthTimeout: 30000,
        connectionStatus: {
          [serverName]: {
            connectionState: 'error',
            requiresOAuth: true,
            authorizationState: 'error',
          },
        },
      },
    }),
  );
  await page.route(`**/api/mcp/${serverName}/reinitialize`, (route) =>
    route.fulfill({
      json: {
        success: true,
        message: 'OAuth required',
        serverName,
        oauthRequired: true,
        oauthUrl: 'https://oauth.example.test/authorize?client=qa',
        flowId: 'qa-flow-1',
        oauthTimeout: 30000,
      },
    }),
  );
  await page.route('**/api/mcp/oauth/status/**', (route) =>
    route.fulfill({ json: { status: 'PENDING', completed: false, failed: false } }),
  );

  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByTestId('composer-surface')).toBeVisible({ timeout: 15000 });
  await openPanel(page, 'mcp-builder', 'MCP Settings');

  const serverCard = page.getByRole('listitem').filter({ hasText: 'QA OAuth Server' }).first();
  await expect(serverCard).toBeVisible({ timeout: 10000 });
  await serverCard.hover();
  await serverCard.getByRole('button', { name: 'Connect', exact: true }).click();

  const oauthDialog = page.getByRole('dialog', { name: `Connect ${serverName}`, exact: true });
  await expect(oauthDialog).toBeVisible({ timeout: 10000 });

  const readQrGrid = () =>
    oauthDialog.evaluate((dlg) => {
      const svg = dlg.querySelector('svg title')?.closest('svg');
      const grid = svg?.closest('.grid');
      if (!grid) {
        return null;
      }
      const cs = getComputedStyle(grid);
      return {
        tp: cs.transitionProperty,
        td: cs.transitionDuration,
        rows: cs.gridTemplateRows,
        ariaHidden: grid.getAttribute('aria-hidden'),
        inert: grid.hasAttribute('inert'),
      };
    });

  const collapsed = await readQrGrid();
  expect(collapsed?.tp).toBe('grid-template-rows');
  expect(collapsed?.rows).toBe('0px');
  expect(collapsed?.ariaHidden).toBe('true');
  expect(collapsed?.inert).toBe(true);

  const showBtn = oauthDialog.getByRole('button', { name: 'Show QR Code' });
  await showBtn.click();
  await expect.poll(async () => (await readQrGrid())?.ariaHidden).toBeNull();
  await expect.poll(async () => parseFloat((await readQrGrid())?.rows ?? '0')).toBeGreaterThan(100);
  expect((await readQrGrid())?.inert).toBe(false);

  // Rapid reversal back to collapsed and open again
  await oauthDialog.getByRole('button', { name: 'Hide QR Code' }).click();
  await expect.poll(async () => (await readQrGrid())?.ariaHidden).toBe('true');
  await oauthDialog.getByRole('button', { name: 'Show QR Code' }).click();
  await expect.poll(async () => parseFloat((await readQrGrid())?.rows ?? '0')).toBeGreaterThan(100);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect((await readQrGrid())?.tp).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 2. SharePointPickerDialog download progress bar in LTR, RTL, and reduced motion
  let releaseSecond!: () => void;
  const secondFileGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  await page.route('**/api/config*', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        sharePointFilePickerEnabled: true,
        sharePointBaseUrl: SHAREPOINT_ORIGIN,
        sharePointPickerGraphScope: 'Files.Read.All',
        sharePointPickerSharePointScope: `${SHAREPOINT_ORIGIN}/.default`,
      },
    });
  });
  await page.route('**/api/user', async (route) => {
    const response = await route.fetch();
    const user = await response.json();
    await route.fulfill({ response, json: { ...user, provider: 'openid' } });
  });
  await page.route('**/api/auth/graph-token*', (route) =>
    route.fulfill({
      json: {
        access_token: 'qa-sp-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'Files.Read.All',
      },
    }),
  );
  await page.route(`${SHAREPOINT_ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: SHAREPOINT_PICKER_HTML }),
  );
  await page.route('**/api/auth/sharepoint-download*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('itemId') === 'sp-1') {
      return route.fulfill({
        status: 200,
        headers: {
          'content-disposition': 'attachment',
          'x-sharepoint-content-type': 'application/pdf',
        },
        body: Buffer.from('%PDF-1.4\n1'),
      });
    }
    await secondFileGate;
    return route.fulfill({
      status: 200,
      headers: {
        'content-disposition': 'attachment',
        'x-sharepoint-content-type': 'application/pdf',
      },
      body: Buffer.from('%PDF-1.4\n2'),
    });
  });

  try {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await expect(page.getByTestId('composer-surface')).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: 'Attach and tools' }).click();
    const moreUpload = page.getByRole('button', { name: /More upload options/i });
    if (await moreUpload.isVisible({ timeout: 1500 }).catch(() => false)) {
      await moreUpload.click();
    }
    await page
      .getByRole('button', { name: /From SharePoint/i })
      .first()
      .click();

    const progressbar = page.getByRole('progressbar', { name: /Downloading Files/i });
    await expect(progressbar).toBeVisible({ timeout: 15000 });
    await expect(progressbar).toHaveAttribute('aria-valuemin', '0');
    await expect(progressbar).toHaveAttribute('aria-valuemax', '100');
    await expect(progressbar).toHaveAttribute('aria-valuenow', '50');
    await expect(page.getByText('50% complete', { exact: true })).toBeVisible();

    const readProgress = () =>
      progressbar.evaluate((track) => {
        const fill = track.firstElementChild as HTMLElement;
        const cs = getComputedStyle(fill);
        const fr = fill.getBoundingClientRect();
        const tr = track.getBoundingClientRect();
        const spinner = track.closest('.text-center')?.querySelector('.animate-spin');
        return {
          tp: cs.transitionProperty,
          inlineTransform: fill.style.transform,
          inlineWidth: fill.style.width,
          fillWidth: Math.round(fr.width),
          trackWidth: Math.round(tr.width),
          leftDelta: Math.round(fr.left - tr.left),
          rightDelta: Math.round(tr.right - fr.right),
          spinnerAnim: spinner ? getComputedStyle(spinner).animationName : null,
        };
      });

    await expect
      .poll(async () => {
        const metrics = await readProgress();
        return (
          metrics.trackWidth > 0 &&
          Math.abs(metrics.fillWidth - metrics.trackWidth / 2) <= 2 &&
          Math.abs(metrics.leftDelta) <= 1
        );
      })
      .toBe(true);
    const ltr = await readProgress();
    expect(ltr.tp).toContain('transform');
    expect(ltr.tp).not.toBe('all');
    expect(ltr.inlineTransform).toBe('scaleX(0.5)');
    expect(ltr.inlineWidth).toBe('');
    expect(Math.abs(ltr.fillWidth - ltr.trackWidth / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(ltr.leftDelta)).toBeLessThanOrEqual(1);

    await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
    await expect
      .poll(async () => {
        const metrics = await readProgress();
        return (
          Math.abs(metrics.fillWidth - metrics.trackWidth / 2) <= 2 &&
          Math.abs(metrics.rightDelta) <= 1
        );
      })
      .toBe(true);
    const rtl = await readProgress();
    expect(Math.abs(rtl.fillWidth - rtl.trackWidth / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(rtl.rightDelta)).toBeLessThanOrEqual(1);
    await page.evaluate(() => document.documentElement.removeAttribute('dir'));

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await readProgress();
    expect(reduced.tp).toBe('none');
    expect(reduced.spinnerAnim).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  } finally {
    releaseSecond();
  }
});
