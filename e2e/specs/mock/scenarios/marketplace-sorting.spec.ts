import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import { uniqueAgentName } from '../agents.helpers';
import { MOCK_ENDPOINTS, fetchJson, getAccessToken, requestJson } from '../helpers';

type Favorite = {
  agentId?: string;
  model?: string;
  endpoint?: string;
  spec?: unknown;
};

type MarketplaceRow = {
  id: string;
  name?: string | null;
  owner_contact?: { name?: string | null; email?: string | null };
  [key: string]: unknown;
};

type MarketplaceResponse = {
  object: string;
  data: MarketplaceRow[];
  first_id: string | null;
  last_id: string | null;
  has_more: boolean;
  after?: string | null;
};

type ResponseWithStatus<T> = {
  status: number;
  body: T;
};

const DESCRIPTION = 'A marketplace sorting scenario agent.';
const INSTRUCTIONS = 'Respond deterministically for marketplace sorting coverage.';

let createdAgentIds: string[] = [];
let originalFavorites: Favorite[] | undefined;

async function createAgent(page: Page, name: string, token: string, authorName?: string) {
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description: DESCRIPTION,
      instructions: INSTRUCTIONS,
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      model_parameters: {},
      category: 'general',
      ...(authorName ? { support_contact: { name: authorName, email: '' } } : {}),
    },
  });
  createdAgentIds.push(agent.id);
  return agent;
}

async function getMarketplace(
  page: Page,
  path: string,
  token: string,
): Promise<ResponseWithStatus<MarketplaceResponse>> {
  const response = await page.request.get(path, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: response.status(), body: (await response.json()) as MarketplaceResponse };
}

async function listCreatedAgents(
  page: Page,
  token: string,
  query: string,
): Promise<MarketplaceResponse> {
  const result = await getMarketplace(page, query, token);
  expect(result.status).toBe(200);
  return result.body;
}

test.describe('marketplace sorting', () => {
  test.describe.configure({ timeout: 90_000 });
  /* `getAccessToken` refreshes through a relative URL from the page, so the tab has to be
     on the app before any of these tests ask for a token. */
  test.beforeEach(async ({ page }) => {
    await page.goto('/agents/all', { timeout: 30_000 });
  });

  test.afterEach(async ({ page }) => {
    const token = await getAccessToken(page).catch(() => undefined);
    if (token) {
      for (const agentId of createdAgentIds.splice(0).reverse()) {
        await requestJson(page, {
          path: `/api/agents/${encodeURIComponent(agentId)}`,
          token,
          method: 'DELETE',
        }).catch(() => undefined);
      }
      if (originalFavorites) {
        await requestJson<Favorite[]>(page, {
          path: '/api/user/settings/favorites',
          token,
          method: 'POST',
          body: { favorites: originalFavorites },
        }).catch(() => undefined);
      }
    } else {
      createdAgentIds = [];
    }
    originalFavorites = undefined;
  });

  test('@scenario:popular-sort-lists-favourites-first popular sort lists favourited agents first and paginates without gaps', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace popular');
    const agents = [];
    for (let index = 0; index < 5; index++) {
      agents.push(await createAgent(page, `${prefix}-${index}`, token));
    }

    originalFavorites = await fetchJson<Favorite[]>(page, '/api/user/settings/favorites', token);
    const favouriteIds = new Set(agents.slice(0, 2).map((agent) => agent.id));
    const favorites = originalFavorites.slice(0, Math.max(0, 50 - favouriteIds.size));
    for (const agentId of favouriteIds) {
      if (!favorites.some((favorite) => favorite.agentId === agentId)) {
        favorites.push({ agentId });
      }
    }
    await requestJson<Favorite[]>(page, {
      path: '/api/user/settings/favorites',
      token,
      method: 'POST',
      body: { favorites },
    });

    const search = encodeURIComponent(prefix);
    const pagedRows: MarketplaceRow[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({ search: prefix, sort: 'popular', limit: '2' });
      if (cursor) {
        params.set('cursor', cursor);
      }
      const result = await getMarketplace(page, `/api/agents?${params.toString()}`, token);
      expect(result.status).toBe(200);
      pagedRows.push(...result.body.data);
      if (result.body.has_more) {
        expect(result.body.after).toBeTruthy();
        cursor = result.body.after ?? undefined;
      } else {
        cursor = undefined;
      }
    } while (cursor);

    const createdIds = new Set(agents.map((agent) => agent.id));
    /* An agent favourited moments before the walk can come back once on a later page, ahead of
       the rows that follow, and the client drops the repeat; read the walk the way it does. */
    const pagedIds = [
      ...new Set(pagedRows.filter((agent) => createdIds.has(agent.id)).map((agent) => agent.id)),
    ];
    expect(pagedIds).toHaveLength(agents.length);
    expect(pagedIds.slice(0, 2).every((id) => favouriteIds.has(id))).toBe(true);
    expect(pagedIds.slice(2).every((id) => !favouriteIds.has(id))).toBe(true);

    await page.goto(`/agents/all?sort=popular&q=${search}`, { timeout: 10000 });
    const expectedNames = pagedIds.map((id) => agents.find((agent) => agent.id === id)!.name!);
    const listItems = page.getByRole('listitem');
    await expect
      .poll(
        async () => {
          const names = await listItems.evaluateAll((items) =>
            items
              .map((item) => item.querySelector('h2')?.textContent?.trim())
              .filter((name): name is string => Boolean(name)),
          );
          return expectedNames.filter((name) => names.includes(name)).length;
        },
        { timeout: 30000 },
      )
      .toBe(expectedNames.length);
    const renderedNames = await listItems.evaluateAll((items) =>
      items
        .map((item) => item.querySelector('h2')?.textContent?.trim())
        .filter((name): name is string => Boolean(name)),
    );
    expect(renderedNames.filter((name) => expectedNames.includes(name))).toEqual(expectedNames);
  });

  test('@scenario:popular-sort-follows-favourites-added-and-removed popular sort moves an agent up when it is favourited and back when it is not', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace popular moves');
    const agents = [];
    for (let index = 0; index < 3; index++) {
      agents.push(await createAgent(page, `${prefix}-${index}`, token));
    }
    const [first, second, third] = agents.map((agent) => agent.id);

    originalFavorites = await fetchJson<Favorite[]>(page, '/api/user/settings/favorites', token);
    const others = originalFavorites.filter(
      (favorite) => !agents.some((agent) => agent.id === favorite.agentId),
    );
    const favourite = async (...agentIds: string[]) => {
      await requestJson<Favorite[]>(page, {
        path: '/api/user/settings/favorites',
        token,
        method: 'POST',
        body: {
          favorites: [
            ...others.slice(0, 50 - agentIds.length),
            ...agentIds.map((agentId) => ({ agentId })),
          ],
        },
      });
    };
    const popular = async () => {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const params = new URLSearchParams({ search: prefix, sort: 'popular', limit: '1' });
        if (cursor) {
          params.set('cursor', cursor);
        }
        const result = await getMarketplace(page, `/api/agents?${params.toString()}`, token);
        expect(result.status).toBe(200);
        ids.push(...result.body.data.map((agent) => agent.id));
        cursor = result.body.has_more ? (result.body.after ?? undefined) : undefined;
      } while (cursor);
      // An agent favourited moments earlier can come back once; the client drops the repeat.
      return [...new Set(ids)];
    };

    // Nobody favourites anything yet: creation order.
    expect(await popular()).toEqual([first, second, third]);

    await favourite(third);
    expect(await popular()).toEqual([third, first, second]);

    await favourite(third, second);
    expect(await popular()).toEqual([second, third, first]);

    await favourite(second);
    expect(await popular()).toEqual([second, first, third]);

    await favourite();
    expect(await popular()).toEqual([first, second, third]);
  });

  test('@scenario:popular-walk-returns-an-agent-that-gains-favourites-mid-walk an agent favourited between two pages of the popular list is not skipped', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace popular walk');
    const agents = [];
    for (let index = 0; index < 4; index++) {
      agents.push(await createAgent(page, `${prefix}-${index}`, token));
    }
    const [first, second, third, fourth] = agents.map((agent) => agent.id);

    originalFavorites = await fetchJson<Favorite[]>(page, '/api/user/settings/favorites', token);
    const others = originalFavorites.filter(
      (favorite) => !agents.some((agent) => agent.id === favorite.agentId),
    );
    const favourite = async (...agentIds: string[]) => {
      await requestJson<Favorite[]>(page, {
        path: '/api/user/settings/favorites',
        token,
        method: 'POST',
        body: {
          favorites: [
            ...others.slice(0, 50 - agentIds.length),
            ...agentIds.map((agentId) => ({ agentId })),
          ],
        },
      });
    };
    const popular = async (cursor?: string) => {
      const params = new URLSearchParams({ search: prefix, sort: 'popular', limit: '1' });
      if (cursor) {
        params.set('cursor', cursor);
      }
      const result = await getMarketplace(page, `/api/agents?${params.toString()}`, token);
      expect(result.status).toBe(200);
      return result.body;
    };

    // Two agents tie on one favourite each, so the earlier-created of them comes first.
    await favourite(third, fourth);
    const firstPage = await popular();
    expect(firstPage.data.map((agent) => agent.id)).toEqual([third]);
    expect(firstPage.has_more).toBe(true);

    // The first agent was not served yet, and now ties the cursor's count with a lower id.
    await favourite(first, third, fourth);
    const seen = firstPage.data.map((agent) => agent.id);
    let cursor = firstPage.after ?? undefined;
    for (let guard = 0; cursor && guard < 10; guard++) {
      const next = await popular(cursor);
      seen.push(...next.data.map((agent) => agent.id));
      cursor = next.has_more ? (next.after ?? undefined) : undefined;
    }

    expect(new Set(seen)).toEqual(new Set([first, second, third, fourth]));
    expect(seen.indexOf(first)).toBeLessThan(seen.indexOf(fourth));
  });

  test('@scenario:popular-sort-reranks-after-another-tab-pins a pin made in another tab re-ranks the cached popular list when it is next shown', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace reconcile');
    const agents = [
      await createAgent(page, `${prefix}-0`, token),
      await createAgent(page, `${prefix}-1`, token),
    ];
    const names = agents.map((agent) => agent.name!);
    originalFavorites = await fetchJson<Favorite[]>(page, '/api/user/settings/favorites', token);

    const renderedOrder = () =>
      page
        .getByRole('listitem')
        .evaluateAll(
          (items, expected) =>
            items
              .map((item) => item.querySelector('h2')?.textContent?.trim())
              .filter((name): name is string => !!name && expected.includes(name)),
          names,
        );
    const chooseSort = async (label: string) => {
      await page.getByTestId('agent-sort-dropdown').click();
      await page.getByRole('option', { name: label, exact: true }).click();
    };

    await page.goto(`/agents/all?sort=popular&q=${encodeURIComponent(prefix)}`, {
      timeout: 10000,
    });
    await expect.poll(renderedOrder, { timeout: 30000 }).toHaveLength(2);
    const initial = await renderedOrder();
    const trailing = initial[1];

    /* The other tab's pin reaches the server directly; this tab only learns of it when
       its favourites query reconciles on the next window focus. */
    const pinned = agents.find((agent) => agent.name === trailing)!;
    await requestJson<Favorite[]>(page, {
      path: '/api/user/settings/favorites',
      token,
      method: 'POST',
      body: {
        favorites: [
          ...originalFavorites.filter((favorite) => favorite.agentId !== pinned.id).slice(0, 49),
          { agentId: pinned.id },
        ],
      },
    });
    const reconciled = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/user/settings/favorites' &&
        response.ok(),
    );
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
    });
    const body = (await (await reconciled).json()) as Favorite[];
    expect(body.some((favorite) => favorite.agentId === pinned.id)).toBe(true);

    /* Not re-sorted under the reader: the open list keeps its order until it is shown again. */
    expect(await renderedOrder()).toEqual(initial);

    /* Newest is the default, so choosing it drops `sort` from the URL. */
    await chooseSort('Newest first');
    await expect(page).not.toHaveURL(/sort=popular/);
    await expect.poll(renderedOrder, { timeout: 30000 }).toHaveLength(2);
    await chooseSort('Popular');
    await expect(page).toHaveURL(/sort=popular/);
    await expect.poll(async () => (await renderedOrder())[0], { timeout: 30000 }).toBe(trailing);
  });

  test('@scenario:author-sort-shows-the-cards-author author sort shows the same author on the card as newest sort', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const agentName = uniqueAgentName('E2E marketplace author');
    const agent = await createAgent(page, agentName, token);
    const search = encodeURIComponent(agentName);

    const newest = await listCreatedAgents(
      page,
      token,
      `/api/agents?search=${search}&sort=newest&limit=10`,
    );
    const authorSorted = await listCreatedAgents(
      page,
      token,
      `/api/agents?search=${search}&sort=author&limit=10`,
    );
    const newestRow = newest.data.find((row) => row.id === agent.id);
    const authorRow = authorSorted.data.find((row) => row.id === agent.id);
    expect(newestRow).toBeDefined();
    expect(authorRow).toBeDefined();
    const authorName = newestRow?.owner_contact?.name?.trim();
    expect(authorName).toBeTruthy();
    expect(authorRow?.owner_contact?.name?.trim()).toBe(authorName);
    for (const row of [newestRow!, authorRow!]) {
      expect(row).not.toHaveProperty('_ownerContactResolved');
      expect(row).not.toHaveProperty('favoriteCount');
      expect(row).not.toHaveProperty('authorDisplayName');
    }

    for (const sort of ['newest', 'author']) {
      await page.goto(`/agents/all?sort=${sort}&q=${search}`, { timeout: 10000 });
      const card = page
        .getByRole('listitem')
        .filter({ has: page.getByRole('heading', { name: agentName, exact: true }) })
        .first();
      await expect(card).toBeVisible();
      await expect(card).toContainText(authorName!);
    }
  });

  test('@scenario:author-sort-walks-every-agent-once-in-author-order author sort pages through every agent once, ordered by author name', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace author walk');
    const authors = ['Zed', 'amy', 'Mia', 'bob', 'Carl'];
    const agents = [];
    for (const [index, author] of authors.entries()) {
      agents.push(await createAgent(page, `${prefix}-${index}`, token, author));
    }
    const expected = ['amy', 'bob', 'Carl', 'Mia', 'Zed'].map(
      (author) => agents[authors.indexOf(author)].id,
    );

    const pages: MarketplaceResponse[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({ search: prefix, sort: 'author', limit: '2' });
      if (cursor) {
        params.set('cursor', cursor);
      }
      const result = await getMarketplace(page, `/api/agents?${params.toString()}`, token);
      expect(result.status).toBe(200);
      pages.push(result.body);
      cursor = result.body.has_more ? (result.body.after ?? undefined) : undefined;
    } while (cursor);

    expect(pages.flatMap((result) => result.data.map((row) => row.id))).toEqual(expected);
    expect(pages.map((result) => result.data.length)).toEqual([2, 2, 1]);
    expect(pages.map((result) => result.has_more)).toEqual([true, true, false]);
    for (const row of pages.flatMap((result) => result.data)) {
      expect(row).not.toHaveProperty('authorSortKey');
      expect(row).not.toHaveProperty('authorDisplayName');
      expect(row).not.toHaveProperty('_ownerContactResolved');
    }
  });

  test('@scenario:author-sort-keeps-its-order-for-a-whole-walk renaming an author between two pages neither skips nor repeats an agent', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace author rename');
    const authors = ['Bea', 'Cal', 'Dee', 'Eve', 'Fay'];
    const agents = [];
    for (const [index, author] of authors.entries()) {
      agents.push(await createAgent(page, `${prefix}-${index}`, token, author));
    }
    const list = async (after?: string) => {
      const params = new URLSearchParams({ search: prefix, sort: 'author', limit: '2' });
      if (after) {
        params.set('cursor', after);
      }
      const result = await getMarketplace(page, `/api/agents?${params.toString()}`, token);
      expect(result.status).toBe(200);
      return result.body;
    };

    const first = await list();
    expect(first.data.map((row) => row.id)).toEqual([agents[0].id, agents[1].id]);

    // The last agent is renamed so that it now sorts before everything the first page returned.
    await requestJson(page, {
      path: `/api/agents/${encodeURIComponent(agents[4].id)}`,
      token,
      method: 'PATCH',
      body: { support_contact: { name: 'Aaa', email: '' } },
    });

    const seen = first.data.map((row) => row.id);
    let cursor = first.has_more ? (first.after ?? undefined) : undefined;
    while (cursor) {
      const next = await list(cursor);
      seen.push(...next.data.map((row) => row.id));
      cursor = next.has_more ? (next.after ?? undefined) : undefined;
    }

    expect(seen).toEqual(agents.map((agent) => agent.id));
    // The next walk starts from the database, so it reflects the rename.
    const fresh = await list();
    expect(fresh.data[0].id).toBe(agents[4].id);
  });

  test('@scenario:unknown-sort-falls-back-to-default-order unknown and repeated sort values fall back to the order the endpoint serves unasked', async ({
    page,
  }) => {
    const token = await getAccessToken(page);
    const prefix = uniqueAgentName('E2E marketplace fallback');
    const first = await createAgent(page, `${prefix}-first`, token);
    const second = await createAgent(page, `${prefix}-second`, token);
    const search = encodeURIComponent(prefix);
    /* The first path names no mode: that is the order the agent selector and the mention
       menu get, and the order an unusable `?sort=` has to keep serving. */
    const paths = [
      `/api/agents?search=${search}&limit=10`,
      `/api/agents?search=${search}&sort=trending&limit=10`,
      `/api/agents?search=${search}&sort=&limit=10`,
      `/api/agents?search=${search}&sort=popular&sort=author&limit=10`,
    ];
    const results = await Promise.all(paths.map((path) => getMarketplace(page, path, token)));
    for (const result of results) {
      expect(result.status).toBe(200);
    }
    const expectedIds = results[0].body.data.map((row) => row.id);
    expect(expectedIds).toHaveLength(2);
    expect(expectedIds).toEqual(expect.arrayContaining([first.id, second.id]));
    for (const result of results.slice(1)) {
      expect(result.body.data.map((row) => row.id)).toEqual(expectedIds);
    }

    await page.goto(`/agents/all?sort=trending&q=${search}`, { timeout: 10000 });
    await expect(page.getByRole('heading', { name: first.name!, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: second.name!, exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
});
