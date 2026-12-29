import type { Page, Route } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  escapeRegExp,
  getAccessToken,
  messagesView,
  mockReply,
  requestJson,
  selectMockEndpoint,
  sendMessage,
} from './helpers';
import { closeContext, expect, test } from './fixtures';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import cleanupUser from '../../setup/cleanupUser';
import { deleteProjects } from './db';

/** Projects this file created, deleted after each test so later specs start without them. */
const created: string[] = [];

/**
 * Creates a project from the all-projects page and returns its id.
 * Project creation navigates to the project workspace (`/projects/:id`).
 */
async function createProject(page: Page, name: string): Promise<string> {
  await page.goto('/projects', { timeout: 10000 });
  await page.getByRole('button', { name: 'New project' }).first().click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();

  await expect(page.getByRole('heading', { name: new RegExp(escapeRegExp(name)) })).toBeVisible();
  const projectId = new URL(page.url()).pathname.split('/projects/')[1];
  expect(projectId).toBeTruthy();
  created.push(projectId);
  return projectId;
}

const uniqueName = (prefix: string) => `${prefix} ${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

test.describe('chat projects', () => {
  test.afterEach(async () => {
    await deleteProjects(created.splice(0));
  });

  test('creates a project with full-width instructions when RAG is disabled', async ({ page }) => {
    test.setTimeout(60000);
    const name = uniqueName('E2E Project');
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), ragEnabled: false },
        });
      },
    );

    await createProject(page, name);
    await expect(page.getByRole('region', { name: 'Files', exact: true })).toHaveCount(0);
    const instructions = page.getByRole('region', { name: 'Instructions', exact: true });
    const widths = await instructions.evaluate((element) => {
      const parent = element.parentElement!;
      const padding = getComputedStyle(parent);
      return {
        instructions: element.getBoundingClientRect().width,
        /** The gutter that separates the column from the workspace separator lives on
         *  this wrapper, so "full width" means the wrapper's content box. */
        available:
          parent.getBoundingClientRect().width -
          Number.parseFloat(padding.paddingLeft) -
          Number.parseFloat(padding.paddingRight),
      };
    });
    expect(widths.instructions).toBeCloseTo(widths.available, 0);

    const header = page.getByRole('main').locator('header');
    const newChat = await header.getByRole('button', { name: /^New chat in / }).boundingBox();
    const settings = await header
      .getByRole('button', { name: 'Project settings', exact: true })
      .boundingBox();
    expect(newChat!.x + newChat!.width).toBeLessThan(settings!.x);
    expect(newChat!.y + newChat!.height / 2).toBeCloseTo(settings!.y + settings!.height / 2, 0);

    await page.goto('/projects', { timeout: 10000 });
    await expect(page.getByRole('button', { name }).first()).toBeVisible();
  });

  test('hands keyboard focus from the file menu to the picker and back @scenario:project-picker-keyboard-focus-round-trip', async ({
    page,
  }) => {
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), ragEnabled: true },
        });
      },
    );
    await createProject(page, uniqueName('E2E File Picker'));
    const addFiles = page.getByRole('button', { name: 'Add files', exact: true });
    await addFiles.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Upload from device' })).toBeFocused();
    await page.keyboard.press('End');
    await expect(page.getByRole('menuitem', { name: 'Choose from your files' })).toBeFocused();
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog');
    await expect(picker.locator(':focus')).toHaveCount(1);
    /* Closing the picker closes the menu that opened it, so focus returns to the menu button. */
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(addFiles).toBeFocused();
  });

  test('edits long project metadata in settings without overflowing mobile layouts', async ({
    page,
  }) => {
    const initialName = uniqueName('Settings project');
    await createProject(page, initialName);
    await page.setViewportSize({ width: 320, height: 844 });
    /** Rename and description edits live in the Project settings dialog rather than inline on the heading. */
    await page.getByRole('button', { name: 'Project settings', exact: true }).click();
    const settingsDialog = page.getByRole('dialog', { name: 'Project settings' });
    const nameInput = settingsDialog.getByRole('textbox', { name: 'Name', exact: true });
    await expect(nameInput).toBeFocused();
    const longName = uniqueName('Settings').padEnd(100, 'x');
    const longDescription = 'd'.repeat(1000);
    await nameInput.fill(longName);
    await settingsDialog.getByRole('textbox', { name: /^Description/ }).fill(longDescription);
    await settingsDialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settingsDialog).toBeHidden();
    await expect(
      page.getByRole('heading', { name: new RegExp(escapeRegExp(longName)) }),
    ).toBeVisible();
    await page.reload();

    const title = page.getByRole('heading', { name: new RegExp(escapeRegExp(longName)) });
    await expect(title).toBeVisible();
    const mobileTitle = await title.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
    }));
    expect(mobileTitle.height).toBeLessThanOrEqual(mobileTitle.lineHeight * 2 + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );

    await page.getByRole('button', { name: 'Project settings', exact: true }).click();
    await expect(settingsDialog.getByRole('textbox', { name: /^Description/ })).toHaveValue(
      longDescription,
    );
    await settingsDialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Unsaved change');
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toBeHidden();
    await expect(
      page.getByRole('heading', { name: new RegExp(escapeRegExp(longName)) }),
    ).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 900 });
    /** The workspace swaps its stacked phone layout for resizable panels at the
     *  breakpoint, remounting the title, and the header's sidebar toggle leaves in
     *  the same commit; measure only once the desktop title is the one rendered. */
    await expect(
      page.getByRole('main').getByRole('button', { name: 'Open sidebar', exact: true }),
    ).toHaveCount(0);
    const desktopTitle = await title.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
    }));
    expect(desktopTitle.height).toBeLessThanOrEqual(desktopTitle.lineHeight + 1);

    await page.setViewportSize({ width: 390, height: 844 });
    /** A phone arrives at phone width: the mobile drawer registers its slide on load, and
     *  crossing back from desktop without a reload leaves it on the desktop toggle path. */
    await page.reload();
    await page.getByRole('main').getByRole('button', { name: 'All projects', exact: true }).click();
    await expect(
      page.locator('main [role="listitem"][aria-posinset]').filter({ hasText: longName }),
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    await page.getByRole('main').getByRole('button', { name: 'Open sidebar', exact: true }).click();
    /** The drawer commits its open state in a transition after the slide starts, and that
     *  commit moves focus to its close button (`mobile/Header.tsx`), which would close a
     *  row menu opened ahead of it; wait for the handoff before opening one. */
    await expect(page.getByTestId('close-sidebar-button')).toBeFocused();
    await page
      .locator('li')
      .filter({ has: page.getByRole('button', { name: longName, exact: true }) })
      .getByRole('button', { name: 'More options', exact: true })
      .click();
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    await expect(settingsDialog).toBeVisible();
    await expect(nameInput).toBeFocused();
    await expect(nameInput).toHaveValue(longName);
  });

  test('persists workspace instructions and exposes a read-only project badge', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const name = uniqueName('E2E Project');
    const projectId = await createProject(page, name);
    const guidance = 'project-guidance-token';

    await page.getByRole('button', { name: 'Edit instructions' }).click();
    const instructionsDialog = page.getByRole('dialog');
    await instructionsDialog
      .getByRole('textbox', { name: 'Instructions' })
      .fill(`Always follow ${guidance} when answering.`);
    await instructionsDialog.getByRole('button', { name: 'Save' }).click();
    await expect(instructionsDialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Edit instructions' })).toBeFocused();
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await sendMessage(page, `E2E_ASSERT_PROJECT_CONTEXT:${guidance}`);
    const transcript = page.getByTestId('screenshot-target');
    await expect(
      transcript.getByText(`E2E project context assertion passed: ${guidance}`),
    ).toBeVisible({
      timeout: 20000,
    });
    await expect(page.getByRole('link', { name: `Open ${name} workspace` })).toBeVisible();

    const conversationUrl = page.url();
    await page.goto(`/projects/${projectId}`, { timeout: 10000 });
    await page.getByRole('button', { name: 'Edit instructions' }).click();
    const updatedDialog = page.getByRole('dialog');
    const updatedGuidance = 'project-updated-guidance-token';
    await updatedDialog
      .getByRole('textbox', { name: 'Instructions' })
      .fill(`Use ${updatedGuidance} for future turns.`);
    await updatedDialog.getByRole('button', { name: 'Save' }).click();
    await expect(updatedDialog).toBeHidden();
    await page.goto(conversationUrl, { timeout: 10000 });
    await sendMessage(page, `E2E_ASSERT_PROJECT_CONTEXT:${updatedGuidance} ${guidance}`);
    await expect(
      transcript.getByText(`E2E project context assertion passed: ${updatedGuidance}`),
    ).toBeVisible({ timeout: 20000 });
    await page.goto(`/projects/${projectId}`, { timeout: 10000 });
    await page.getByRole('button', { name: 'Edit instructions' }).click();
    const clearDialog = page.getByRole('dialog');
    await clearDialog.getByRole('textbox', { name: 'Instructions' }).fill('');
    await clearDialog.getByRole('button', { name: 'Save' }).click();
    await expect(clearDialog).toBeHidden();
    await page.goto(conversationUrl, { timeout: 10000 });
    await sendMessage(page, `E2E_ASSERT_PROJECT_CONTEXT:- ${updatedGuidance}`);
    await expect(transcript.getByText('E2E project context assertion passed: -')).toBeVisible({
      timeout: 20000,
    });

    await page.reload({ timeout: 10000 });
    await expect(page).toHaveURL(conversationUrl);
    await expect(page.getByRole('link', { name: `Open ${name} workspace` })).toBeVisible();
  });
  test('starts a project-scoped chat and persists it under the project', async ({ page }) => {
    test.setTimeout(120000);
    const name = uniqueName('E2E Project');
    const projectId = await createProject(page, name);

    // The workspace exposes a composer entry to start a chat in the project.
    await expect(page.getByRole('button', { name: `New chat in ${name}` }).first()).toBeVisible();

    // Open the project-scoped new-chat landing directly.
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });

    // The interactive project chip is present, and the composer is scoped.
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toHaveAttribute('placeholder', new RegExp(name));

    // Switch to a mock endpoint so the message streams without a real API key;
    // the project scope must be retained across the model switch.
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();

    // Send the message; it streams a reply and the new chat opens at /c/:id.
    const response = await sendMessage(page, 'hello from a project');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    // Expand the project in the sidebar and confirm the chat is filed under it.
    const projectRow = page.getByRole('button', { name }).first();
    if ((await projectRow.getAttribute('aria-expanded')) !== 'true') {
      await projectRow.click();
    }
    await expect(
      page.getByTestId(`project-chats-${projectId}`).getByTestId('convo-item').first(),
    ).toBeVisible();

    const conversationUrl = page.url();
    await page.reload({ timeout: 10000 });
    await expect(page).toHaveURL(conversationUrl);

    const reloadedProjectRow = page.getByRole('button', { name }).first();
    if ((await reloadedProjectRow.getAttribute('aria-expanded')) !== 'true') {
      await reloadedProjectRow.click();
    }
    await expect(
      page.getByTestId(`project-chats-${projectId}`).getByTestId('convo-item').first(),
    ).toBeVisible();
  });

  test('removes the project scope via the chip ×', async ({ page }) => {
    test.setTimeout(60000);
    const name = uniqueName('E2E Project');
    const projectId = await createProject(page, name);

    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();

    await page.getByRole('button', { name: 'Remove from project' }).click();

    // Chip disappears and the URL drops the project scope.
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeHidden();
    await expect(page).toHaveURL((url) => !url.searchParams.has('projectId'));
  });

  test('drops the project scope when the scoped project is deleted', async ({ page }) => {
    test.setTimeout(90000);
    const name = uniqueName('E2E Project');
    const projectId = await createProject(page, name);

    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();

    // Delete the scoped project from the sidebar while it is selected on the landing.
    const row = page.getByRole('button', { name, exact: true }).first();
    await expect(row).toBeVisible();
    const item = row.locator('..');
    await item.hover();
    await item.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();

    // The stale chip is gone, the URL drops the now-dead project scope, and the
    // composer reverts to an unscoped chat (placeholder no longer names the project).
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeHidden();
    await expect(page).toHaveURL((url) => !url.searchParams.has('projectId'));
    await expect(page.getByRole('textbox', { name: 'Message input' })).not.toHaveAttribute(
      'placeholder',
      new RegExp(name),
    );
  });

  test('a member uses a shared project until it is taken back, and chats stay private', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const name = uniqueName('E2E Shared');
    const projectId = await createProject(page, name);
    const address = `/workspace/projects/${projectId}`;
    const token = await getAccessToken(page);
    const instructions = 'Answer in one sentence.';
    await requestJson(page, {
      path: `/api/projects/${projectId}`,
      token,
      method: 'PATCH',
      body: { instructions },
    });

    const member = getSecondaryE2EUser();
    await cleanupUser(member);
    const context = await browser.newContext({
      baseURL,
      locale: 'en-US',
      storageState: { cookies: [], origins: [] },
    });
    try {
      const { email, password } = member;
      const registered = await context.request.post('/api/auth/register', {
        data: { name: member.name, email, password, confirm_password: password },
      });
      expect(registered.ok()).toBe(true);
      const { user } = await (
        await context.request.post('/api/auth/login', { data: { email, password } })
      ).json();
      const principal = { type: 'user', id: user.id, name: member.name, email, source: 'local' };
      const share = (updated: object[], removed: object[] = []) =>
        requestJson(page, {
          path: `/api/permissions/project/${projectId}`,
          token,
          method: 'PUT',
          body: { updated, removed },
        });

      const visitor = await context.newPage();
      await visitor.goto(address);
      await expect(visitor.getByText('Project not found')).toBeVisible();

      await share([{ ...principal, accessRoleId: 'project_viewer' }]);
      await visitor.goto(address);
      await expect(visitor.getByRole('heading', { name })).toBeVisible();
      await expect(visitor.getByText(/^Shared by .+ · Viewer$/)).toBeVisible();
      await expect(visitor.getByText(instructions)).toBeVisible();
      await expect(visitor.getByRole('button', { name: 'Project settings' })).toHaveCount(0);
      await expect(visitor.getByRole('button', { name: 'Edit instructions' })).toHaveCount(0);

      await share([{ ...principal, accessRoleId: 'project_editor' }]);
      await visitor.reload();
      await expect(visitor.getByText(/^Shared by .+ · Editor$/)).toBeVisible();
      await expect(visitor.getByRole('button', { name: 'Edit instructions' })).toBeVisible();

      /** A chat of the member is in the project for them, and for nobody else. */
      await visitor.goto(`/c/new?projectId=${projectId}`);
      await selectMockEndpoint(visitor, MOCK_ENDPOINTS[0]);
      const sent = await sendMessage(visitor, 'A private question');
      expect(sent.ok()).toBe(true);
      await expect(mockReply(visitor)).toBeVisible();
      await expect(visitor).toHaveURL(/\/c\/(?!new)/);
      const chat = visitor.url();
      const badge = visitor.getByRole('link', { name: new RegExp(escapeRegExp(name)) });
      await expect(badge.first()).toBeVisible();

      await page.goto(address);
      await expect(page.getByRole('heading', { name })).toBeVisible();
      await expect(page.getByText('A private question')).toHaveCount(0);
      const chatId = new URL(chat).pathname.split('/c/')[1];
      const seen = await page.request.get(`/api/convos/${chatId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(seen.ok()).toBe(false);

      await share([], [principal]);
      await visitor.goto(address);
      await expect(visitor.getByText('Project not found')).toBeVisible();
      await visitor.goto(chat);
      await expect(mockReply(visitor)).toBeVisible();
      await expect(badge).toHaveCount(0);
    } finally {
      await closeContext(context);
      await cleanupUser(member);
    }
  });

  test('a member reads a chat shared with the project, as it was, until that ends', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const name = uniqueName('E2E Shared Chat');
    const projectId = await createProject(page, name);
    const address = `/workspace/projects/${projectId}`;
    const token = await getAccessToken(page);

    const signUp = async (user: ReturnType<typeof getSecondaryE2EUser>) => {
      await cleanupUser(user);
      const context = await browser.newContext({
        baseURL,
        locale: 'en-US',
        storageState: { cookies: [], origins: [] },
      });
      const { email, password } = user;
      const registered = await context.request.post('/api/auth/register', {
        data: { name: user.name, email, password, confirm_password: password },
      });
      expect(registered.ok()).toBe(true);
      const signedIn = await context.request.post('/api/auth/login', { data: { email, password } });
      return { context, id: (await signedIn.json()).user.id };
    };
    const member = getSecondaryE2EUser();
    const outsider = { ...member, name: 'E2E Outsider', email: `outsider-${member.email}` };
    const [ana, cem] = [await signUp(member), await signUp(outsider)];
    try {
      const principal = {
        type: 'user',
        id: ana.id,
        name: member.name,
        email: member.email,
        source: 'local',
        accessRoleId: 'project_viewer',
      };
      await requestJson(page, {
        path: `/api/permissions/project/${projectId}`,
        token,
        method: 'PUT',
        body: { updated: [principal], removed: [] },
      });

      /** The chat starts outside the project, with an image. */
      await page.goto('/c/new');
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      await page.getByRole('button', { name: 'Attach and tools' }).click();
      const chooser = page.waitForEvent('filechooser');
      const uploaded = page.waitForResponse(
        (response) =>
          response.url().includes('/api/files') && response.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Upload to provider', exact: true }).click();
      await (
        await chooser
      ).setFiles({
        name: 'shared.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAHUlEQVQ4jWNwaDjwnxLMMGrA/9EwODAaBg3DIgwACY9/HwbtciYAAAAASUVORK5CYII=',
          'base64',
        ),
      });
      expect((await uploaded).ok()).toBe(true);
      expect((await sendMessage(page, 'The first question')).ok()).toBe(true);
      await expect(mockReply(page)).toBeVisible();
      await expect(page).toHaveURL(/\/c\/(?!new)/);
      const chat = page.url();

      const openShare = async () => {
        await page.getByRole('button', { name: 'Chat options' }).click();
        await page.getByTestId('share-conversation-menu-item').click();
        return page
          .getByRole('dialog', { name: 'Share chat' })
          .getByRole('region', { name: 'Share with project' });
      };
      let dialog = await openShare();
      await expect(page.getByRole('dialog', { name: 'Share chat' })).toBeFocused();
      await dialog.getByRole('combobox', { name: 'Project' }).click();
      await page.getByRole('option', { name }).click();
      await expect(
        dialog.getByText(/can read this chat, also people who join later/),
      ).toBeVisible();
      await expect(dialog.getByRole('switch', { name: 'Include 1 file' })).toBeChecked();
      await dialog.getByRole('button', { name: 'Add and share' }).click();
      await expect(dialog.getByText(/can read this chat as it was on/)).toBeVisible();

      await page.goto(chat);
      expect((await sendMessage(page, 'A later question')).ok()).toBe(true);
      await expect(mockReply(page)).toHaveCount(2);

      /** The member finds it on the project page, with the image and without what came later. */
      const reader = await ana.context.newPage();
      await reader.goto(address);
      await reader.getByRole('region', { name: 'Shared chats' }).getByRole('link').first().click();
      await expect(reader).toHaveURL(new RegExp(`${address}/chats/[0-9a-f]{24}$`));
      const shared = reader.url();
      await expect(reader.getByText('The first question')).toBeVisible();
      await expect(reader.getByText('A later question')).toHaveCount(0);
      await expect(reader.getByText(/^Shared by /)).toBeVisible();
      const image = reader.locator('img[src*="/api/projects/"]').first();
      await expect
        .poll(() => image.evaluate((node) => node instanceof HTMLImageElement && node.naturalWidth))
        .toBe(16);

      const visitor = await cem.context.newPage();
      await visitor.goto(shared);
      await expect(visitor.getByText(/This chat is no longer shared/)).toBeVisible();

      /** A copy of their own, in the project, that the author never sees. */
      await reader.getByRole('button', { name: 'Continue in my own chat' }).click();
      await expect(reader).toHaveURL(/\/c\/(?!new)/);
      await expect(reader.getByText('The first question')).toBeVisible();
      expect(reader.url()).not.toBe(chat);

      dialog = await openShare();
      await expect(dialog.getByText('2 newer messages are not included.')).toBeVisible();
      await dialog.getByRole('button', { name: 'Update' }).click();
      await expect(dialog.getByText(/newer message/)).toHaveCount(0);
      await reader.goto(shared);
      await expect(reader.getByText('A later question')).toBeVisible();

      await dialog.getByRole('button', { name: 'Stop sharing' }).click();
      await expect(dialog.getByRole('button', { name: 'Share with project' })).toBeVisible();
      await reader.reload();
      await expect(reader.getByText(/This chat is no longer shared/)).toBeVisible();
      await page.goto(chat);
      await expect(mockReply(page)).toHaveCount(2);
    } finally {
      await closeContext(ana.context);
      await closeContext(cem.context);
      await cleanupUser(member);
      await cleanupUser(outsider);
    }
  });

  test('an open project page follows a member who is removed, without losing their edit', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const name = uniqueName('E2E Removed');
    const projectId = await createProject(page, name);
    const token = await getAccessToken(page);
    const member = getSecondaryE2EUser();
    await cleanupUser(member);
    const context = await browser.newContext({
      baseURL,
      locale: 'en-US',
      storageState: { cookies: [], origins: [] },
    });
    try {
      const { email, password } = member;
      const registered = await context.request.post('/api/auth/register', {
        data: { name: member.name, email, password, confirm_password: password },
      });
      expect(registered.ok()).toBe(true);
      const { user } = await (
        await context.request.post('/api/auth/login', { data: { email, password } })
      ).json();
      const principal = {
        type: 'user',
        id: user.id,
        name: member.name,
        email,
        source: 'local',
        accessRoleId: 'project_editor',
      };
      const share = (updated: object[], removed: object[] = []) =>
        requestJson(page, {
          path: `/api/permissions/project/${projectId}`,
          token,
          method: 'PUT',
          body: { updated, removed },
        });
      await share([principal]);

      const visitor = await context.newPage();
      await visitor.goto(`/workspace/projects/${projectId}`);
      await visitor.getByRole('button', { name: 'Edit instructions' }).click();
      const dialog = visitor.getByRole('dialog');
      const typed = `not saved yet ${projectId}`;
      await dialog.getByRole('textbox').fill(typed);

      await share([], [principal]);
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(dialog.getByRole('textbox')).toHaveValue(typed);
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      /** At once: a missing project is not looked up again and again. */
      await expect(visitor.getByText('Project not found')).toBeVisible({ timeout: 3000 });
      await expect(visitor.getByRole('link', { name: new RegExp(escapeRegExp(name)) })).toHaveCount(
        0,
      );
    } finally {
      await closeContext(context);
      await cleanupUser(member);
    }
  });

  test('switches the project via the chip combobox', async ({ page }) => {
    test.setTimeout(90000);
    const nameA = uniqueName('E2E Project A');
    const nameB = uniqueName('E2E Project B');
    await createProject(page, nameA);
    const projectIdA = new URL(page.url()).pathname.split('/projects/')[1];
    await createProject(page, nameB);
    const projectIdB = new URL(page.url()).pathname.split('/projects/')[1];

    await page.goto(`/c/new?projectId=${projectIdA}`, { timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();

    // Open the combobox and pick the other project.
    await page.locator('#project-landing-select').click();
    await page.getByRole('option', { name: nameB }).click();

    await expect(page).toHaveURL(new RegExp(`projectId=${projectIdB}`));
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveAttribute(
      'placeholder',
      new RegExp(nameB),
    );
  });

  /** Ways a first send from a project can be refused. `deleted` is the server's own refusal of a
   *  project that is gone; the others refuse the send while the project is fine. */
  const refusals = [
    { name: 'the project is gone', deleted: true, lookupFails: false },
    { name: 'the project is gone and cannot be looked up', deleted: true, lookupFails: true },
    { name: 'the send is refused for another reason', deleted: false, lookupFails: false },
    {
      name: 'it is refused while the project cannot be looked up',
      deleted: false,
      lookupFails: true,
    },
  ];

  for (const { name, deleted, lookupFails } of refusals) {
    test(`keeps a refused first message and its attachment when ${name}`, async ({ page }) => {
      test.setTimeout(90_000);
      const projectId = await createProject(page, uniqueName('E2E Refused'));
      await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();

      const input = page.getByRole('textbox', { name: 'Message input' });
      const typed = `typed before the refusal ${projectId}`;
      await input.fill(typed);
      await input.evaluate((element, text) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
        );
      }, 'A pasted line long enough to become a file.\n'.repeat(120));
      const attachment = page.getByText('pasted-text.txt').first();
      await expect(attachment).toBeVisible();
      /* Until it is uploaded, a paste can be sent as text, so the send button does not wait for it. */
      await expect(page.getByTestId('composer-tray').locator('[aria-busy=true]')).toHaveCount(0, {
        timeout: 30000,
      });
      await expect(page.getByTestId('send-button')).toBeEnabled();

      if (lookupFails) {
        await page.route(
          (url) => url.pathname === `/api/projects/${projectId}`,
          (route) => route.fulfill({ status: 500, json: { error: 'lookup failed' } }),
        );
      }
      if (deleted) {
        await deleteProjects([projectId]);
      } else {
        await page.route(
          (url) => url.pathname.startsWith('/api/agents/chat/'),
          (route) => route.fulfill({ status: 403, json: { error: 'refused' } }),
          { times: 1 },
        );
      }
      await input.press('Enter');

      const messages = messagesView(page);
      /* A sent message shows a paste by its file name, or by its text once that has loaded. */
      const pasted = messages
        .getByText('pasted-text.txt')
        .or(messages.getByText(/A pasted line long enough/))
        .first();
      const notice = page.getByRole('alert');
      await expect(
        notice.getByText(deleted ? 'Project not found' : 'refused', { exact: true }),
      ).toBeVisible();
      await expect(input).toHaveValue(typed);
      await expect(attachment).toBeVisible();
      /* Only a project the server says is gone leaves the address, and nothing is sent again. */
      const dropsScope = deleted && !lookupFails;
      await expect(page).toHaveURL(
        (url) => url.searchParams.get('projectId') === (dropsScope ? null : projectId),
      );
      await expect(input).toHaveValue(typed);

      const retried = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().includes('/api/agents/chat/'),
      );
      await page.getByTestId('send-button').click();
      const response = await retried;
      const body = response.request().postDataJSON() as {
        files?: unknown[];
        chatProjectId?: string;
      };
      expect(body.files).toHaveLength(1);
      expect(body.chatProjectId).toBe(dropsScope ? undefined : projectId);
      /* Accepted, the message is saved with its chat; refused again, it stays in the box. */
      if (response.ok()) {
        await expect(page).toHaveURL(/\/c\/(?!new)[0-9a-f-]+/);
        await page.reload();
        await expect(messages.getByText(typed)).toBeVisible();
        await expect(pasted).toBeVisible();
      } else {
        await expect(notice.getByText('Project not found', { exact: true })).toBeVisible();
        await expect(input).toHaveValue(typed);
        await expect(attachment).toBeVisible();
      }
    });
  }
});

test.describe('a refused message and the project in the address', () => {
  const isSend = (url: URL) => url.pathname.startsWith('/api/agents/chat/');
  const refuse = async (route: Route) => route.fulfill({ status: 403, json: { error: 'refused' } });

  async function deleteFromSidebar(page: Page, name: string) {
    const item = page.getByRole('button', { name, exact: true }).first().locator('..');
    await item.hover();
    await item.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  }

  async function compose(page: Page, typed: string) {
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await page.getByRole('textbox', { name: 'Message input' }).fill(typed);
    await expect(page.getByTestId('send-button')).toBeEnabled();
  }

  /** The message is back in the box, the address names no other project, and sending again goes
   *  where the screen says. */
  async function expectKept(page: Page, typed: string, projectId?: string) {
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveValue(typed);
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('projectId') === (projectId ?? null),
    );
    const sent = page.waitForRequest((r) => r.method() === 'POST' && isSend(new URL(r.url())));
    await page.getByTestId('send-button').click();
    const body = (await sent).postDataJSON() as { chatProjectId?: string };
    expect(body.chatProjectId).toBe(projectId);
    await expect(messagesView(page).getByText(typed)).toBeVisible();
  }

  test('stays through Back and Forward and is not sent into the other project', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const other = await createProject(page, uniqueName('E2E Other'));
    await page.goto(`/c/new?projectId=${other}`, { timeout: 10000 });
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();
    await page.getByTestId('new-chat-button').click();
    await expect(page).toHaveURL((url) => !url.searchParams.has('projectId'));
    const typed = `kept through history ${other}`;
    await compose(page, typed);
    await page.route(isSend, refuse, { times: 1 });
    await page.getByTestId('send-button').click();
    await expect(page.getByRole('alert').getByText('refused', { exact: true })).toBeVisible();

    await page.goBack();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveValue(typed);
    await page.goForward();
    await expectKept(page, typed);
  });

  test('stays when its project is deleted from the sidebar afterwards', async ({ page }) => {
    test.setTimeout(90_000);
    const name = uniqueName('E2E Refused');
    const projectId = await createProject(page, name);
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    const typed = `kept after deletion ${projectId}`;
    await compose(page, typed);
    await page.route(isSend, refuse, { times: 1 });
    await page.getByTestId('send-button').click();
    await expect(page.getByRole('alert').getByText('refused', { exact: true })).toBeVisible();

    await deleteFromSidebar(page, name);
    await expectKept(page, typed);
  });

  test('stays when its project is deleted while the send is still running', async ({ page }) => {
    test.setTimeout(90_000);
    const name = uniqueName('E2E Refused');
    const projectId = await createProject(page, name);
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    const typed = `kept during deletion ${projectId}`;
    await compose(page, typed);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      isSend,
      async (route) => {
        await held;
        await refuse(route);
      },
      { times: 1 },
    );
    await page.getByTestId('send-button').click();
    await deleteFromSidebar(page, name);
    release();
    await expect(page.getByRole('alert').getByText('refused', { exact: true })).toBeVisible();
    await expectKept(page, typed);
  });

  test('stays when it is rerun before the project lookup has answered', async ({ page }) => {
    test.setTimeout(90_000);
    const projectId = await createProject(page, uniqueName('E2E Refused'));
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    const typed = `kept while looking up ${projectId}`;
    await compose(page, typed);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      (url) => url.pathname === `/api/projects/${projectId}`,
      async (route) => {
        await held;
        await route.continue();
      },
    );
    await deleteProjects([projectId]);
    await page.getByTestId('send-button').click();
    await expect(page.getByRole('alert').getByText('Project not found')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveValue(typed);
    await page.getByTestId('send-button').click();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveValue(typed);
    release();
    await expect(page).toHaveURL((url) => !url.searchParams.has('projectId'));
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveValue(typed);
  });

  test('does not follow the person into a new chat they open', async ({ page }) => {
    test.setTimeout(90_000);
    await page.addInitScript(() => localStorage.setItem('duringRunDefaultAction', '"queue"'));
    const projectId = await createProject(page, uniqueName('E2E Refused'));
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    const typed = `left behind ${projectId}`;
    const followUp = `for a new chat ${projectId}`;
    await compose(page, typed);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      isSend,
      async (route) => {
        await held;
        await refuse(route);
      },
      { times: 1 },
    );
    await page.getByTestId('send-button').click();
    await page.getByRole('textbox', { name: 'Message input' }).fill(followUp);
    await expect(page.getByTestId('during-run-send-button')).toBeVisible();
    await page.getByRole('textbox', { name: 'Message input' }).press('Enter');
    const row = page.getByTestId('queued-message-row').filter({ hasText: followUp });
    await expect(row).toBeVisible();
    release();
    await expect(page.getByRole('alert').getByText('refused', { exact: true })).toBeVisible();

    const sent = page.waitForRequest((r) => r.method() === 'POST' && isSend(new URL(r.url())));
    await row.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Start in a new chat' }).click();
    const body = (await sent).postDataJSON() as { text: string; chatProjectId?: string };
    expect(body).toMatchObject({ text: followUp });
    expect(body.chatProjectId).toBeUndefined();
    await expect(messagesView(page).getByText(typed)).toHaveCount(0);
  });

  test('stays when another model is picked for the retry', async ({ page }) => {
    test.setTimeout(90_000);
    const projectId = await createProject(page, uniqueName('E2E Refused'));
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    const typed = `kept across models ${projectId}`;
    await compose(page, typed);
    await page.route(isSend, refuse, { times: 1 });
    await page.getByTestId('send-button').click();
    await expect(page.getByRole('alert').getByText('refused', { exact: true })).toBeVisible();

    await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
    await expectKept(page, typed, projectId);
  });

  test('opens a project again once access to it is back', async ({ page }) => {
    test.setTimeout(90_000);
    const name = uniqueName('E2E Refused');
    const projectId = await createProject(page, name);
    await page.goto(`/c/new?projectId=${projectId}`, { timeout: 10000 });
    await compose(page, `refused once ${projectId}`);
    let away = true;
    await page.route(
      (url) => url.pathname === `/api/projects/${projectId}`,
      (route) =>
        away
          ? route.fulfill({ status: 404, json: { error: 'Project not found' } })
          : route.continue(),
    );
    await page.route(
      isSend,
      (route) =>
        route.fulfill({ status: 404, json: { error: 'Conversation context unavailable' } }),
      { times: 1 },
    );
    await page.getByTestId('send-button').click();
    await expect(page).toHaveURL((url) => !url.searchParams.has('projectId'));

    away = false;
    await page
      .getByRole('link', { name: `New chat in ${name}` })
      .first()
      .click();
    await expect(page.getByRole('button', { name: 'Remove from project' })).toBeVisible();
    await expect(page).toHaveURL((url) => url.searchParams.get('projectId') === projectId);
  });
});
