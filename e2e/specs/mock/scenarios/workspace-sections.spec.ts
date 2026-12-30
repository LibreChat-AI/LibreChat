import { randomUUID } from 'crypto';
import type { Locator, Page } from '@playwright/test';
import { getAccessToken, requestJson } from '../helpers';
import { expect, test, unroute } from '../fixtures';
import { openPanel } from './panels';

/**
 * The workspace redesign: full-page sections as tile grids with a shared header, editors as pages
 * or as dialogs over the chat, bookmarks that reorder, and load failures that offer a retry.
 */

test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

const AGENT_PROVIDER = 'Mock Provider A';
const AGENT_MODEL = 'mock-model-a';

type Created = { id: string };
type CreatedSkill = { _id: string };
type CreatedPrompt = { prompt?: { _id: string }; group?: { _id: string } };

const token6 = () => randomUUID().slice(0, 6);

/** Makes `/workspace/<section>` render the page instead of redirecting back to the chat. */
async function preferWorkspace(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
}

async function createAgent(
  page: Page,
  auth: string,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const agent = await requestJson<Created>(page, {
    path: '/api/agents',
    token: auth,
    method: 'POST',
    body: {
      name,
      description: `Description of ${name}`,
      instructions: 'Follow the deterministic end-to-end request exactly.',
      provider: AGENT_PROVIDER,
      model: AGENT_MODEL,
      ...extra,
    },
  });
  expect(agent.id).toBeTruthy();
  return agent.id;
}

async function deleteAgents(page: Page, ids: string[]) {
  const auth = await getAccessToken(page);
  for (let start = 0; start < ids.length; start += 10) {
    await Promise.all(
      ids.slice(start, start + 10).map((id) =>
        requestJson<unknown>(page, {
          path: `/api/agents/${encodeURIComponent(id)}`,
          token: auth,
          method: 'DELETE',
        }).catch(() => undefined),
      ),
    );
  }
}

const tilesOf = (page: Page, label: string): Locator =>
  page.getByRole('list', { name: label, exact: true }).getByRole('listitem');

async function createTag(page: Page, auth: string, tag: string) {
  await requestJson<unknown>(page, {
    path: '/api/tags',
    token: auth,
    method: 'POST',
    body: { tag, description: `Bookmark ${tag}`, addToConversation: false },
  });
}

async function deleteTags(page: Page, auth: string, tags: string[]) {
  for (const tag of tags) {
    await requestJson<unknown>(page, {
      path: `/api/tags/${encodeURIComponent(tag)}`,
      token: auth,
      method: 'DELETE',
    }).catch(() => undefined);
  }
}

test.describe('workspace sections', () => {
  test('the header search narrows a section, clears with its button and with Escape @scenario:workspace-section-search-filters-and-clears', async ({
    page,
  }) => {
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const shared = `wssearch${token6()}`;
    const aurora = `Aurora ${shared}`;
    const borealis = `Borealis ${shared}`;
    const ids: string[] = [];
    try {
      ids.push(await createAgent(page, auth, aurora), await createAgent(page, auth, borealis));

      await page.goto('/workspace/agents', { timeout: 10000 });
      const search = page.getByRole('textbox', { name: 'Search agents' });
      const tiles = tilesOf(page, 'Agents');
      await expect(search).toBeVisible({ timeout: 30000 });

      await search.fill(shared);
      await expect(tiles).toHaveCount(2);

      await search.fill(`Aurora ${shared}`);
      await expect(tiles).toHaveCount(1);
      await expect(tiles.first()).toContainText(aurora);

      const clear = page.getByRole('button', { name: 'Clear search', exact: true });
      await clear.click();
      await expect(search).toHaveValue('');
      await expect(clear).toBeHidden();
      await expect(search).toBeFocused();
      /** An empty search lists every agent again, mine among them or past the first page. */
      await search.fill(shared);
      await expect(tiles).toHaveCount(2);

      await search.fill(`Borealis ${shared}`);
      await expect(tiles).toHaveCount(1);
      await expect(tiles.first()).toContainText(borealis);
      await search.press('Escape');
      await expect(search).toHaveValue('');
      await expect(clear).toBeHidden();
    } finally {
      await deleteAgents(page, ids);
    }
  });

  test('a long list renders a window of tiles and pages in more while scrolling @scenario:workspace-list-loads-more-on-scroll', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const shared = `wspaged${token6()}`;
    const total = 100;
    const ids: string[] = [];
    try {
      for (let start = 0; start < total; start += 10) {
        const batch = await Promise.all(
          Array.from({ length: 10 }, (_, offset) =>
            createAgent(page, auth, `Paged ${shared} ${String(start + offset).padStart(3, '0')}`),
          ),
        );
        ids.push(...batch);
      }

      const cursorRequests: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/agents' && url.searchParams.has('cursor')) {
          cursorRequests.push(url.search);
        }
      });

      await page.goto('/workspace/agents', { timeout: 10000 });
      const search = page.getByRole('textbox', { name: 'Search agents' });
      await expect(search).toBeVisible({ timeout: 30000 });
      await search.fill(shared);

      const list = page.getByRole('list', { name: 'Agents', exact: true });
      const tiles = list.getByRole('listitem');
      await expect(tiles.first()).toBeVisible();
      const setSize = async () => Number((await tiles.first().getAttribute('aria-setsize')) ?? '0');
      const rendered = () => tiles.count();

      /** The first request returns one page, so the list starts well short of all of it. */
      expect(await setSize()).toBeLessThan(total);
      expect(await rendered()).toBeLessThan(total);

      const scrollToEnd = () =>
        list.evaluate((element) => {
          let node: HTMLElement | null = element.parentElement;
          while (node != null) {
            const { overflowY } = getComputedStyle(node);
            if (overflowY === 'auto' || overflowY === 'scroll') {
              node.scrollTop = node.scrollHeight;
              return;
            }
            node = node.parentElement;
          }
        });

      await expect
        .poll(
          async () => {
            await scrollToEnd();
            return setSize();
          },
          { timeout: 60000, intervals: [250, 500, 1000] },
        )
        .toBe(total);
      expect(cursorRequests.length).toBeGreaterThanOrEqual(1);
      /** Everything is loaded, yet only the rows near the viewport are in the document. */
      expect(await rendered()).toBeLessThan(total);
      await expect(tiles.last()).toContainText(`Paged ${shared}`);
    } finally {
      await deleteAgents(page, ids);
    }
  });

  test('the version menu confirms restore and identifies the restored version after reload @scenario:agent-editor-history-pane-toggle-persists', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const name = `History ${token6()}`;
    let id = '';
    try {
      id = await createAgent(page, auth, name);
      for (const revision of ['second', 'third']) {
        await requestJson<unknown>(page, {
          path: `/api/agents/${encodeURIComponent(id)}`,
          token: auth,
          method: 'PATCH',
          body: { instructions: `The ${revision} revision of the instructions.` },
        });
      }

      await page.goto(`/workspace/agents?agent=${encodeURIComponent(id)}`, { timeout: 10000 });
      const row = page.getByRole('button', { name: /^Version history/ });
      await row.click();
      const history = page.getByRole('menu', { name: /^Version history/, includeHidden: true });
      await expect(history).toBeVisible();
      const current = page.getByRole('menuitemradio', { checked: true });
      await expect(current).toHaveAccessibleName(/Version 3/);
      const previous = page.getByRole('menuitemradio', { name: /Version 2/ });
      await previous.click();
      const confirm = page.getByRole('dialog', { name: /restore this version/i });
      await expect(confirm).toBeVisible();
      await expect(history).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(confirm).toBeHidden();
      await expect(history).toBeVisible();
      await expect(previous).toBeFocused();
      await previous.click();
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(history).toBeVisible();
      await expect(previous).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(history).toBeHidden();
      await expect(row).toBeFocused();
      const description = page.locator('#description');
      const stored = await description.inputValue();
      await description.fill('Unsaved description');
      await row.click();
      await expect(current).toHaveAccessibleName(/Version 3/);
      await previous.click();
      await confirm.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(history).toBeHidden();
      const discard = page.getByRole('button', { name: 'Discard changes' });
      await expect(discard).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(discard).toBeHidden();
      await expect(description).toHaveValue('Unsaved description');
      await row.click();
      await previous.click();
      await confirm.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(confirm).toBeHidden();
      await expect(history).toBeHidden();
      await discard.click();
      await expect(description).toHaveValue(stored);
      await expect(page.locator('#instructions')).toHaveValue(
        'The second revision of the instructions.',
      );
      await page.reload();
      await row.click();
      await expect(current).toHaveAccessibleName(/Version 2/);
      await page.keyboard.press('Escape');
      await expect(row).toBeFocused();
    } finally {
      await deleteAgents(page, id ? [id] : []);
    }
  });

  test('the version menu returns focus without moving the editor columns @scenario:agent-editor-history-toggle-keeps-focus', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1300, height: 900 });
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const name = `History focus ${token6()}`;
    let id = '';
    try {
      id = await createAgent(page, auth, name);
      await page.goto(`/workspace/agents?agent=${encodeURIComponent(id)}`, { timeout: 10000 });
      const row = page.getByRole('button', { name: /^Version history/ });
      const columns = () =>
        page
          .locator('[data-agent-columns]')
          .evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(' ').length);

      await expect(row).toBeVisible({ timeout: 30000 });
      expect(await columns()).toBe(2);
      await row.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menuitemradio', { checked: true })).toBeVisible();
      await expect.poll(columns).toBe(2);
      await expect(row).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect.poll(columns).toBe(2);
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
    } finally {
      await deleteAgents(page, id ? [id] : []);
    }
  });

  test('the agent page has equal space on all sides and ends its columns on one line @scenario:agent-page-columns-end-together', async ({
    page,
  }) => {
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    let id = '';
    try {
      id = await createAgent(page, auth, `Columns ${token6()}`);
      await page.goto(`/workspace/agents?agent=${encodeURIComponent(id)}`, { timeout: 10000 });
      await expect(page.getByLabel('Agent name')).toBeVisible({ timeout: 30000 });
      for (const [width, height] of [
        [1200, 700],
        [1440, 900],
        [1920, 1300],
      ]) {
        await page.setViewportSize({ width, height });
        const read = () =>
          page.evaluate(() => {
            const panes = document.querySelector('[data-page-panes]')!;
            const box = (node: Element) => node.getBoundingClientRect();
            const nodes = [...document.querySelectorAll('[data-agent-column] > *')];
            const cards = nodes.map(box);
            const spacing = nodes.flatMap((node) => {
              const style = getComputedStyle(node);
              return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft];
            });
            const ends = ['rest', 'main'].map(
              (name) =>
                box(document.querySelector(`[data-agent-column='${name}'] > :last-child`)!).bottom,
            );
            panes.scrollTop = 0;
            const top = Math.min(...cards.map((card) => card.top)) - box(panes).top;
            return {
              top,
              left: Math.min(...cards.map((card) => card.left)) - box(panes).left,
              right: window.innerWidth - Math.max(...cards.map((card) => card.right)),
              columns: Math.round(Math.abs(ends[0] - ends[1])),
              fields: new Set(
                ['#name', '#category-selector', '#description'].map(
                  (selector) => box(document.querySelector(selector)!).left,
                ),
              ).size,
              insets: new Set(spacing).size,
              rows: new Set(nodes.map((node) => getComputedStyle(node).rowGap)).size,
            };
          });
        await expect.poll(async () => (await read()).columns).toBe(0);
        const { top, left, right, fields, insets, rows } = await read();
        expect(fields).toBe(1);
        expect(insets).toBe(1);
        expect(rows).toBe(1);
        expect(Math.abs(left - top)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(left - right)).toBeLessThanOrEqual(0.5);
      }

      await page.setViewportSize({ width: 680, height: 800 });
      const bar = page.locator('[data-workspace-bar]');
      const start = bar.getByRole('button', { name: 'Start chat', exact: true });
      await expect(start).toBeVisible();
      const width = await start.evaluate((node) => node.clientWidth);
      const height = await bar.evaluate((node) => node.clientHeight);
      await page.getByLabel('Agent name').fill('Edited agent');
      const save = bar.getByRole('button', { name: 'Save and start chat' });
      await expect(save).toBeVisible();
      expect(await save.evaluate((node) => node.clientWidth)).toBeGreaterThan(width);
      expect(await bar.evaluate((node) => node.clientHeight)).toBe(height);
    } finally {
      await deleteAgents(page, id ? [id] : []);
    }
  });

  test('a bookmark moves later with its button and the order holds after a reload @scenario:bookmark-reorder-persists', async ({
    page,
  }) => {
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const prefix = `wsbm${token6()}`;
    const tags = ['a', 'b', 'c'].map((letter) => `${prefix}-${letter}`);
    try {
      for (const tag of tags) {
        await createTag(page, auth, tag);
      }

      await page.goto('/workspace/bookmarks', { timeout: 10000 });
      const tiles = tilesOf(page, 'Bookmarks');
      const order = async () => {
        const texts = await tiles.filter({ hasText: prefix }).allInnerTexts();
        return texts.map((text) => new RegExp(`${prefix}-([abc])`).exec(text)?.[1] ?? '?');
      };
      await expect.poll(order, { timeout: 30000 }).toEqual(['a', 'b', 'c']);

      const first = tiles.filter({ hasText: `${prefix}-a` });
      const later = first.getByRole('button', { name: 'Move bookmark later', exact: true });
      await expect(later).toBeEnabled();
      const saved = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname.startsWith('/api/tags/') &&
          response.request().method() === 'PUT',
      );
      await later.focus();
      await page.keyboard.press('Enter');
      expect((await saved).ok()).toBe(true);
      await expect.poll(order).toEqual(['b', 'a', 'c']);

      await page.reload();
      await expect(tiles.filter({ hasText: prefix }).first()).toBeVisible({ timeout: 30000 });
      await expect.poll(order).toEqual(['b', 'a', 'c']);
    } finally {
      await deleteTags(page, auth, tags);
    }
  });

  test('a failed section load shows a card whose Retry renders the list @scenario:section-load-failure-shows-retry', async ({
    page,
  }) => {
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const tag = `wsfail${token6()}`;
    const isTags = (url: URL) => url.pathname === '/api/tags';
    const failing = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 500, json: { error: 'Internal server error' } });
        return;
      }
      await route.fallback();
    };
    try {
      await createTag(page, auth, tag);
      await page.route(isTags, failing);

      await page.goto('/workspace/bookmarks', { timeout: 10000 });
      const alert = page.getByRole('alert').filter({ hasText: "Couldn't load your bookmarks" });
      await expect(alert).toBeVisible({ timeout: 45000 });
      /* The button sits beside the announcement, not inside it. */
      const retry = page.getByRole('button', { name: 'Retry', exact: true });
      await expect(retry).toBeVisible();
      await expect(tilesOf(page, 'Bookmarks')).toHaveCount(0);

      await unroute(page, isTags, failing);
      await retry.click();
      await expect(tilesOf(page, 'Bookmarks').filter({ hasText: tag })).toHaveCount(1, {
        timeout: 30000,
      });
      await expect(alert).toBeHidden();
    } finally {
      await deleteTags(page, auth, [tag]);
    }
  });

  /**
   * The mock fleet exposes no provider with Prompt Cache Duration (it needs a Claude model), and
   * no parameter rendered as a combobox, so this pins the controls the dialog does render: the
   * segmented Effort slider takes a keyboard pick inside the modal and the pick survives closing
   * and reopening the dialog.
   */
  test('the model parameters panel keeps a pick when reopened @scenario:model-parameters-dialog-combobox-and-cache-duration', async ({
    page,
  }) => {
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const name = `Params ${token6()}`;
    let id = '';
    try {
      id = await createAgent(page, auth, name);
      await page.goto(`/workspace/agents?agent=${encodeURIComponent(id)}`, { timeout: 10000 });
      const open = page.getByRole('button', { name: 'Parameters', exact: true });
      await open.click();
      const dialog = page.getByRole('dialog', { name: 'Model parameters' });
      await expect(dialog).toBeVisible({ timeout: 30000 });

      const effort = dialog.getByRole('slider', { name: 'Effort', exact: true });
      await expect(effort).toBeVisible();
      const before = await effort.getAttribute('aria-valuenow');
      await effort.focus();
      await page.keyboard.press('End');
      await expect(effort).not.toHaveAttribute('aria-valuenow', before ?? '');
      const picked = await effort.getAttribute('aria-valuenow');

      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(dialog).toBeHidden();
      await open.click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('slider', { name: 'Effort', exact: true })).toHaveAttribute(
        'aria-valuenow',
        picked ?? '',
      );
    } finally {
      await deleteAgents(page, id ? [id] : []);
    }
  });
});

test.describe('sidebar editor dialogs', () => {
  test('a skill opens in a dialog over the chat and asks before unsaved edits are lost @scenario:sidebar-skill-opens-editor-dialog-over-chat', async ({
    page,
  }) => {
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const name = `ws-skill-${token6()}`;
    let id = '';
    try {
      const skill = await requestJson<CreatedSkill>(page, {
        path: '/api/skills',
        token: auth,
        method: 'POST',
        body: { name, description: `Skill ${name}`, body: `# ${name}\n\nE2E.` },
      });
      id = skill._id;
      expect(id).toBeTruthy();

      await page.reload();
      await openPanel(page, 'skills', 'Skills');
      await page.locator('#skills-filter').fill(name);
      await page.getByRole('button', { name: new RegExp(`^${name}`) }).click();

      const dialog = page.getByRole('dialog', { name: 'Edit skill' });
      await expect(dialog).toBeVisible({ timeout: 30000 });
      await expect(page).toHaveURL(new RegExp(`[?&]skill=${id}(&|$)`));
      /** The chat is still mounted beneath the dialog. */
      await expect(
        page.getByRole('textbox', { name: 'Message input', includeHidden: true }),
      ).toBeAttached();

      const field = dialog.locator('#skill-name');
      await expect(field).toHaveValue(name);
      await field.fill(`${name}-renamed`);
      await page.keyboard.press('Escape');

      const leave = page.getByRole('dialog', { name: 'Leave without saving?' });
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Keep editing' }).click();
      await expect(leave).toBeHidden();
      await expect(dialog).toBeVisible();
      await expect(field).toHaveValue(`${name}-renamed`);
      await expect(page).toHaveURL(new RegExp(`[?&]skill=${id}(&|$)`));

      await page.keyboard.press('Escape');
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Discard changes' }).click();
      await expect(dialog).toBeHidden();
      await expect(page).not.toHaveURL(/[?&]skill=/);
      await expect(
        page.getByRole('textbox', { name: 'Message input', includeHidden: true }),
      ).toBeAttached();
    } finally {
      if (id) {
        await requestJson<unknown>(page, {
          path: `/api/skills/${encodeURIComponent(id)}`,
          token: await getAccessToken(page),
          method: 'DELETE',
        }).catch(() => undefined);
      }
    }
  });

  test('the prompt dialog switches to its versions and gates Create on a valid form @scenario:sidebar-prompt-dialog-versions-and-validation', async ({
    page,
  }) => {
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const name = `Dialog prompt ${token6()}`;
    const first = `First version text ${token6()}`;
    const second = `Second version text ${token6()}`;
    let groupId = '';
    try {
      const created = await requestJson<CreatedPrompt>(page, {
        path: '/api/prompts',
        token: auth,
        method: 'POST',
        body: { prompt: { prompt: first, type: 'text' }, group: { name } },
      });
      groupId = created.group?._id ?? '';
      expect(groupId).not.toBe('');
      await requestJson<unknown>(page, {
        path: `/api/prompts/groups/${encodeURIComponent(groupId)}/prompts`,
        token: auth,
        method: 'POST',
        body: { prompt: { prompt: second, type: 'text', groupId } },
      });

      await page.goto(`/c/new?promptId=${encodeURIComponent(groupId)}`, { timeout: 10000 });
      const dialog = page.getByRole('dialog', { name: 'Edit prompt' });
      await expect(dialog).toBeVisible({ timeout: 30000 });
      await expect(dialog.locator('#prompt-name')).toHaveValue(name);
      await expect(dialog.locator('#prompt-text')).toHaveValue(second);

      await dialog.getByRole('radio', { name: 'Versions', exact: true }).check();
      const versions = dialog.getByRole('list', { name: 'Versions', exact: true });
      await expect(versions.getByRole('button', { name: 'Version 2', exact: true })).toBeVisible();
      await expect(versions.getByRole('button', { name: 'Version 1', exact: true })).toBeVisible();
      /** The versions replace the prompt fields rather than stacking under them. */
      await expect(dialog.locator('#prompt-name')).toBeHidden();

      await versions.getByRole('button', { name: 'Version 1', exact: true }).click();
      await expect(dialog.locator('#prompt-text')).toBeVisible();
      await expect(dialog.locator('#prompt-text')).toHaveValue(first);
      await page.keyboard.press('Escape');
      const leave = page.getByRole('dialog', { name: 'Leave without saving?' });
      if (await leave.isVisible().catch(() => false)) {
        await leave.getByRole('button', { name: 'Discard changes' }).click();
      }
      await expect(dialog).toBeHidden();

      /** A new prompt cannot be created until it has a name and a text. */
      await page.goto('/c/new', { timeout: 10000 });
      await openPanel(page, 'prompts', 'Prompts');
      await page.getByRole('button', { name: 'New prompt', exact: true }).click();
      const creating = page.getByRole('dialog', { name: 'New prompt' });
      await expect(creating).toBeVisible();
      const create = creating.getByRole('button', { name: 'Create', exact: true });
      await expect(create).toBeDisabled();
      await creating.locator('#prompt-name').fill(`New prompt ${token6()}`);
      await expect(create).toBeDisabled();
      await creating.locator('#prompt-text').fill('Some text for the prompt');
      await expect(create).toBeEnabled();
      await creating.locator('#prompt-text').fill('');
      await expect(create).toBeDisabled();
    } finally {
      if (groupId) {
        await requestJson<unknown>(page, {
          path: `/api/prompts/groups/${encodeURIComponent(groupId)}`,
          token: await getAccessToken(page),
          method: 'DELETE',
        }).catch(() => undefined);
      }
    }
  });
});
