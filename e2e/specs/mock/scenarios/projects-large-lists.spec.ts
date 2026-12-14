import type { Page, Route } from '@playwright/test';
import { expect, test } from '../fixtures';
import { openChatHistory } from './sidebar';

type SyntheticProject = {
  _id: string;
  name: string;
  description: string;
  instructions: string;
  conversationCount: number;
  fileCount: number;
  lastConversationAt: string;
  updatedAt: string;
  createdAt: string;
};

function makeSyntheticProjects(count: number): SyntheticProject[] {
  const baseMs = Date.parse('2026-12-01T12:00:00.000Z');
  return Array.from({ length: count }, (_, index) => {
    const num = index + 1;
    const iso = new Date(baseMs - index * 3_600_000).toISOString();
    if (index === 0) {
      return {
        _id: `syn-proj-${num}`,
        name: 'Benachrichtigungseinstellungen — Q4 Launch Architecture',
        description:
          'https://example.test/workspaces/acme/projects/2026-q4-architecture-review-notes',
        instructions: 'Synthetic project instructions.',
        conversationCount: 1284,
        fileCount: 0,
        lastConversationAt: '1970-01-01T00:00:00.000Z',
        updatedAt: '2026-11-28T15:00:00.000Z',
        createdAt: iso,
      };
    }
    if (index === 1) {
      return {
        _id: `syn-proj-${num}`,
        name: 'Sentinel Epoch Project',
        description: 'Project with epoch timestamps only.',
        instructions: '',
        conversationCount: 1,
        fileCount: 0,
        lastConversationAt: '1970-01-01T00:00:00.000Z',
        updatedAt: '1970-01-01T00:00:00.000Z',
        createdAt: '1970-01-01T00:00:00.000Z',
      };
    }
    if (index === 2) {
      return {
        _id: `syn-proj-${num}`,
        name: 'Invalid Timestamp Project',
        description: 'Project with invalid date strings.',
        instructions: '',
        conversationCount: 0,
        fileCount: 0,
        lastConversationAt: 'not-a-date',
        updatedAt: '',
        createdAt: '',
      };
    }
    return {
      _id: `syn-proj-${num}`,
      name: `Synthetic Project ${num}`,
      description: `Notes for synthetic project ${num}.`,
      instructions: '',
      conversationCount: (num * 7) % 250,
      fileCount: 0,
      lastConversationAt: iso,
      updatedAt: iso,
      createdAt: iso,
    };
  });
}

/** The projects list scrolls inside the page column, not the whole page. */
async function scrollProjectsToEnd(page: Page) {
  await page
    .getByRole('main')
    .getByRole('list', { name: 'Your projects' })
    .evaluate((list) => {
      let node = list.parentElement;
      while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) {
        node = node.parentElement;
      }
      if (node) {
        node.scrollTop = node.scrollHeight;
      }
    });
}

async function fulfillJson(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

test.describe('projects large lists, error recovery, zoom, and formatting', () => {
  test('virtualizes 1,010 projects and bounds sidebar rows with an All projects path @scenario:projects-virtualized-extreme-counts', async ({
    page,
  }) => {
    const projects = makeSyntheticProjects(1010);
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => fulfillJson(route, 200, { projects, nextCursor: null }),
    );

    await page.goto('/projects', { timeout: 15000 });
    const list = page.getByRole('main').getByRole('list', { name: 'Your projects' });
    await expect(list).toBeVisible();

    const firstItem = list.getByRole('listitem').first();
    await expect(firstItem).toHaveAttribute('aria-setsize', '1010');
    const mountedArticles = await page.locator('main [role="listitem"] > div').count();
    expect(mountedArticles).toBeGreaterThan(0);
    expect(mountedArticles).toBeLessThan(60);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Scroll to the bottom and verify the final project mounts cleanly.
    await scrollProjectsToEnd(page);
    await expect(
      page.locator('main [role="listitem"] > div').filter({ hasText: 'Synthetic Project 1010' }),
    ).toBeVisible();

    // Sidebar caps inline project rows to 5 and provides an All projects path.
    await openChatHistory(page);
    const history = page.getByRole('region', { name: 'Chats', exact: true });
    const projectsToggle = history.getByRole('button', { name: 'Projects', exact: true });
    if ((await projectsToggle.getAttribute('aria-expanded')) === 'false') {
      await projectsToggle.click();
    }
    const sidebarSection = projectsToggle.locator(
      'xpath=ancestor::div[contains(@class,"group/section")]',
    );
    await expect(
      sidebarSection.getByRole('button', { name: 'More options', exact: true }),
    ).toHaveCount(5);
    await expect(
      sidebarSection.locator('ul').getByRole('button', { name: 'All projects', exact: true }),
    ).toBeVisible();
  });

  test('surfaces retryable error states for initial 500, cursor page failure, and workspace 500 vs 404 @scenario:projects-error-and-retry-states', async ({
    page,
  }) => {
    test.setTimeout(90000);
    const projects = makeSyntheticProjects(36);
    let failInitial = true;
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => {
        if (failInitial) {
          return fulfillJson(route, 500, { error: 'Projects unavailable' });
        }
        return fulfillJson(route, 200, { projects: projects.slice(0, 4), nextCursor: null });
      },
    );

    await page.goto('/projects', { timeout: 15000 });
    const mainAlert = page
      .getByRole('main')
      .getByRole('alert')
      .filter({ hasText: 'Could not load projects' });
    await expect(mainAlert).toBeVisible({ timeout: 25000 });
    await expect(page.getByRole('main').getByText('No projects yet')).toHaveCount(0);

    failInitial = false;
    await mainAlert.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.locator('main [role="listitem"] > div').first()).toBeVisible({
      timeout: 15000,
    });
    await expect(mainAlert).toHaveCount(0);

    // Mid-list cursor failure keeps page-1 cards and retries page 2 on demand.
    await page.unroute((url) => url.pathname === '/api/projects');
    let failPage2 = true;
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (!cursor) {
          return fulfillJson(route, 200, { projects: projects.slice(0, 18), nextCursor: 'page-2' });
        }
        if (failPage2) {
          return fulfillJson(route, 500, { error: 'Page 2 unavailable' });
        }
        return fulfillJson(route, 200, { projects: projects.slice(18, 36), nextCursor: null });
      },
    );

    await page.goto('/projects', { timeout: 15000 });
    await expect(page.locator('main [role="listitem"] > div').first()).toBeVisible();
    await scrollProjectsToEnd(page);
    const page2Alert = page
      .getByRole('main')
      .getByRole('alert')
      .filter({ hasText: 'Could not load projects' });
    await expect(page2Alert).toBeVisible({ timeout: 25000 });
    expect(await page.locator('main [role="listitem"] > div').count()).toBeGreaterThan(0);

    failPage2 = false;
    await page2Alert.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page2Alert).toHaveCount(0, { timeout: 15000 });
    await scrollProjectsToEnd(page);
    await expect(
      page.locator('main [role="listitem"] > div').filter({ hasText: 'Synthetic Project 36' }),
    ).toBeVisible();

    // Workspace distinguishes HTTP 500 (retryable) from HTTP 404 (not found).
    let workspaceStatus = 500;
    await page.route(
      (url) => url.pathname === '/api/projects/syn-proj-err',
      (route) =>
        workspaceStatus === 500
          ? fulfillJson(route, 500, { error: 'Server error' })
          : fulfillJson(route, 404, { error: 'Project not found' }),
    );
    await page.goto('/projects/syn-proj-err', { timeout: 15000 });
    const wsAlert = page.getByRole('alert').filter({ hasText: 'Could not load this project' });
    await expect(wsAlert).toBeVisible({ timeout: 25000 });
    await expect(page.getByText('Project not found')).toHaveCount(0);

    workspaceStatus = 404;
    await wsAlert.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByText('Project not found')).toBeVisible({ timeout: 25000 });
  });

  test('keeps cards and actions inside 320px under 150% and 200% zoom and RTL @scenario:projects-responsive-zoom-rtl', async ({
    page,
  }) => {
    const projects = makeSyntheticProjects(6);
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => fulfillJson(route, 200, { projects, nextCursor: null }),
    );

    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/projects', { timeout: 15000 });
    await expect(page.locator('main [role="listitem"] > div').first()).toBeVisible();

    for (const variant of [
      { fontSize: '24px', dir: 'ltr' },
      { fontSize: '32px', dir: 'ltr' },
      { fontSize: '24px', dir: 'rtl' },
    ]) {
      await page.evaluate(({ fontSize, dir }) => {
        document.documentElement.style.fontSize = fontSize;
        document.documentElement.dir = dir;
      }, variant);
      await page.waitForTimeout(100);

      const geometry = await page.evaluate(() => {
        const main = document.querySelector('main');
        const card = document.querySelector('main [role="listitem"] > div');
        const moreBtn = card?.querySelector('button[aria-label="More options"]');
        const cardRect = card?.getBoundingClientRect();
        const moreRect = moreBtn?.getBoundingClientRect();
        return {
          mainScrollWidth: main?.scrollWidth ?? 0,
          mainClientWidth: main?.clientWidth ?? 0,
          cardLeft: cardRect?.left ?? -999,
          cardRight: cardRect?.right ?? 999,
          moreLeft: moreRect?.left ?? -999,
          moreRight: moreRect?.right ?? 999,
        };
      });

      expect(geometry.mainScrollWidth).toBeLessThanOrEqual(geometry.mainClientWidth + 1);
      expect(geometry.cardLeft).toBeGreaterThanOrEqual(0);
      expect(geometry.cardRight).toBeLessThanOrEqual(321);
      expect(geometry.moreLeft).toBeGreaterThanOrEqual(0);
      expect(geometry.moreRight).toBeLessThanOrEqual(321);
    }
  });

  test('formats localized chat counts and suppresses epoch and invalid timestamps @scenario:projects-formatting-and-sentinel-dates', async ({
    page,
  }) => {
    const projects = makeSyntheticProjects(4);
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => fulfillJson(route, 200, { projects, nextCursor: null }),
    );
    await page.route(
      (url) => url.pathname === '/api/projects/syn-proj-1',
      (route) => fulfillJson(route, 200, projects[0]),
    );
    await page.route(
      (url) => url.pathname === '/api/convos' && url.searchParams.get('projectId') === 'syn-proj-1',
      (route) =>
        fulfillJson(route, 200, {
          conversations: [
            {
              conversationId: 'syn-epoch-chat',
              title: 'Epoch Chat',
              endpoint: 'openAI',
              chatProjectId: 'syn-proj-1',
              updatedAt: '1970-01-01T00:00:00.000Z',
              createdAt: '1970-01-01T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
    );

    await page.goto('/projects', { timeout: 15000 });
    const firstCard = page.locator('main [role="listitem"] > div').first();
    await expect(firstCard).toContainText('1,284 chats');
    await expect(firstCard).toContainText('Nov 28, 2026');
    const secondCard = page.locator('main [role="listitem"] > div').nth(1);
    await expect(secondCard).toContainText('1 chat');
    await expect(page.getByRole('main')).not.toContainText('1970');
    await expect(page.getByRole('main')).not.toContainText('Invalid Date');

    await page.goto('/projects/syn-proj-1', { timeout: 15000 });
    await expect(page.locator('#project-chats-heading')).toContainText('1,284');
    await expect(page.getByRole('main').getByText('Epoch Chat')).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText('1970');
    await expect(page.getByRole('main')).not.toContainText('Invalid Date');
  });

  test('preserves menu and hoisted dialog keyboard focus across rename and delete @scenario:projects-hoisted-dialogs-keyboard-focus', async ({
    page,
  }) => {
    const projects = makeSyntheticProjects(4);
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => fulfillJson(route, 200, { projects, nextCursor: null }),
    );
    await page.route(
      (url) => url.pathname.startsWith('/api/projects/syn-proj-'),
      async (route) => {
        const id = decodeURIComponent(
          new URL(route.request().url()).pathname.slice('/api/projects/'.length),
        );
        if (route.request().method() === 'PATCH') {
          const body = route.request().postDataJSON() as { name?: string; description?: string };
          const match = projects.find((item) => item._id === id);
          if (match) {
            if (body.name != null) match.name = body.name;
            if (body.description != null) match.description = body.description;
          }
          return fulfillJson(route, 200, match ?? { _id: id, ...body });
        }
        if (route.request().method() === 'DELETE') {
          const idx = projects.findIndex((item) => item._id === id);
          if (idx >= 0) projects.splice(idx, 1);
          return fulfillJson(route, 200, { deleted: true, projectId: id });
        }
        return route.fallback();
      },
    );

    await page.goto('/projects', { timeout: 15000 });
    const card = page
      .locator('main [role="listitem"] > div')
      .filter({ hasText: 'Synthetic Project 4' });
    const trigger = card.getByRole('button', { name: 'More options', exact: true });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Edit project', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Edit project' });
    await expect(dialog).toBeVisible();
    const nameInput = dialog.getByRole('textbox', { name: 'Project name', exact: true });
    await expect(nameInput).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Rename and verify list updates cleanly.
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Edit project', exact: true }).click();
    await nameInput.fill('Synthetic Project 4 Renamed');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();
    const renamedCard = page
      .locator('main [role="listitem"] > div')
      .filter({ hasText: 'Synthetic Project 4 Renamed' });
    await expect(renamedCard).toBeVisible();

    // Delete via hoisted delete dialog and verify card is removed.
    await renamedCard.getByRole('button', { name: 'More options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete project?' });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(deleteDialog).toBeHidden();
    await expect(renamedCard).toHaveCount(0);
  });

  test('keeps sidebar loading height stable, preserves active project past cap, and avoids empty inline snap @scenario:projects-sidebar-large-list-stability', async ({
    page,
  }) => {
    // 1. Cold empty load: h-9 spinner swaps to h-9 "New project" without shifting height.
    let releaseEmpty: (() => void) | null = null;
    const emptyGate = new Promise<void>((resolve) => {
      releaseEmpty = resolve;
    });
    await page.route(
      (url) => url.pathname === '/api/projects',
      async (route) => {
        await emptyGate;
        return fulfillJson(route, 200, { projects: [], nextCursor: null });
      },
    );

    await page.goto('/c/new', { timeout: 15000 });
    await openChatHistory(page);
    const history = page.getByRole('region', { name: 'Chats', exact: true });
    const projectsToggle = history.getByRole('button', { name: 'Projects', exact: true });
    const sidebarSection = projectsToggle.locator(
      'xpath=ancestor::div[contains(@class,"group/section")]',
    );
    const loadingBox = await sidebarSection
      .getByRole('status', { name: 'Loading...' })
      .boundingBox();
    releaseEmpty?.();
    const newProjectBtn = sidebarSection.getByRole('button', { name: 'New project', exact: true });
    await expect(newProjectBtn).toBeVisible();
    const emptyBtnBox = await newProjectBtn.boundingBox();
    expect(loadingBox).not.toBeNull();
    expect(emptyBtnBox).not.toBeNull();
    expect(Math.abs((loadingBox?.height ?? 0) - (emptyBtnBox?.height ?? 0))).toBeLessThanOrEqual(1);

    // 1b. ClickHouse compact theme at 125% zoom in RTL: h-theme-button-sm spinner still matches
    // the themed "New project" button height with <=1px delta (no 4px/5px compact-theme shift).
    await page.unroute((url) => url.pathname === '/api/projects');
    let releaseThemedEmpty: (() => void) | null = null;
    const themedEmptyGate = new Promise<void>((resolve) => {
      releaseThemedEmpty = resolve;
    });
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const config = (await response.json()) as Record<string, unknown>;
        const existingInterface =
          typeof config.interface === 'object' && config.interface !== null
            ? (config.interface as Record<string, unknown>)
            : {};
        return route.fulfill({
          response,
          contentType: 'application/json',
          body: JSON.stringify({
            ...config,
            interface: {
              ...existingInterface,
              theme: 'clickhouse',
            },
          }),
        });
      },
    );
    await page.route(
      (url) => url.pathname === '/api/projects',
      async (route) => {
        await themedEmptyGate;
        return fulfillJson(route, 200, { projects: [], nextCursor: null });
      },
    );

    await page.goto('/c/new', { timeout: 15000 });
    await page.waitForFunction(
      () => document.documentElement.dataset.theme === 'clickhouse',
      null,
      { timeout: 15000 },
    );
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '20px';
      document.documentElement.dir = 'rtl';
    });
    await openChatHistory(page);
    const themedLoadingBox = await sidebarSection
      .getByRole('status', { name: 'Loading...' })
      .boundingBox();
    releaseThemedEmpty?.();
    await expect(newProjectBtn).toBeVisible();
    const themedEmptyBtnBox = await newProjectBtn.boundingBox();
    expect(themedLoadingBox).not.toBeNull();
    expect(themedEmptyBtnBox).not.toBeNull();
    expect(
      Math.abs((themedLoadingBox?.height ?? 0) - (themedEmptyBtnBox?.height ?? 0)),
    ).toBeLessThanOrEqual(1);
    await page.unroute((url) => url.pathname === '/api/config');
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
      document.documentElement.dir = 'ltr';
    });

    // 2. Large list with active project past index 4 and 0 chats: active project stays visible
    // and auto-expanded inline loading matches the 1-line empty state height.
    await page.unroute((url) => url.pathname === '/api/projects');
    const projects = makeSyntheticProjects(12);
    projects[8].conversationCount = 0;
    await page.route(
      (url) => url.pathname === '/api/projects',
      (route) => fulfillJson(route, 200, { projects, nextCursor: null }),
    );
    await page.route(
      (url) => url.pathname === '/api/projects/syn-proj-9',
      (route) => fulfillJson(route, 200, projects[8]),
    );
    let releaseChats: (() => void) | null = null;
    const chatsGate = new Promise<void>((resolve) => {
      releaseChats = resolve;
    });
    await page.route(
      (url) => url.pathname === '/api/convos' && url.searchParams.get('projectId') === 'syn-proj-9',
      async (route) => {
        await chatsGate;
        return fulfillJson(route, 200, { conversations: [], nextCursor: null });
      },
    );

    await page.goto('/projects/syn-proj-9', { timeout: 15000 });
    await openChatHistory(page);
    const activeProjectBtn = sidebarSection.getByRole('button', {
      name: 'Synthetic Project 9',
      exact: true,
    });
    await expect(activeProjectBtn).toBeVisible();
    await expect(activeProjectBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(
      sidebarSection.locator('ul').getByRole('button', { name: 'All projects', exact: true }),
    ).toBeVisible();
    // 5 capped head rows + 1 highlighted active row = 6 rows.
    await expect(
      sidebarSection.getByRole('button', { name: 'More options', exact: true }),
    ).toHaveCount(6);

    const inlineLoading = page.getByTestId('project-chats-loading-syn-proj-9');
    await expect(inlineLoading).toBeVisible();
    const inlineLoadingBox = await inlineLoading.boundingBox();
    releaseChats?.();
    const emptyChatsMsg = sidebarSection.getByText('No chats yet');
    await expect(emptyChatsMsg).toBeVisible();
    const emptyChatsBox = await emptyChatsMsg.boundingBox();
    expect(inlineLoadingBox).not.toBeNull();
    expect(emptyChatsBox).not.toBeNull();
    expect(
      Math.abs((inlineLoadingBox?.height ?? 0) - (emptyChatsBox?.height ?? 0)),
    ).toBeLessThanOrEqual(4);
  });
});
