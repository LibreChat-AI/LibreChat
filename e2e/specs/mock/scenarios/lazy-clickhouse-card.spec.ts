import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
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
 * The card for a ClickHouse server's tools is drawn with Click UI, the largest library the chat can
 * load. It sits in a chunk of its own that only an opened card may download. A card that cannot get it
 * reloads the page once, as the app's other chunks do, and then shows what any other tool shows.
 */

const ASSETS = path.resolve(__dirname, '../../../../client/dist/assets');
const CLICK_UI = /\/assets\/click-ui\.[\w-]+\.(?:js|css)$/;
const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const QUERY = 'SELECT name, stock FROM garden.plants';
const ROWS = [
  { name: 'Lavender', stock: 412 },
  { name: 'Hosta', stock: 58 },
];

/** A worker-served chunk would not show up as a request of the page. */
test.use({ serviceWorkers: 'block' });

function recordClickUI(page: Page): string[] {
  const requested: string[] = [];
  page.on('request', (request) => {
    if (CLICK_UI.test(new URL(request.url()).pathname)) {
      requested.push(request.url());
    }
  });
  return requested;
}

async function seedQuery() {
  const conversationId = randomUUID();
  const parentMessageId = randomUUID();
  const messages: SeedMessage[] = [
    {
      messageId: parentMessageId,
      parentMessageId: NO_PARENT,
      isCreatedByUser: true,
      sender: 'User',
      text: 'How many plants are left?',
    },
    {
      messageId: randomUUID(),
      parentMessageId,
      isCreatedByUser: false,
      sender: 'Assistant',
      text: '',
      content: [
        {
          type: 'tool_call',
          tool_call: {
            id: `query-${conversationId.slice(0, 8)}`,
            name: 'run_select_query_mcp_clickhouse',
            args: JSON.stringify({ query: QUERY }),
            output: JSON.stringify({ status: 200, result: { data: ROWS, rows: ROWS.length } }),
            progress: 1,
          },
        },
        { type: 'text', text: 'Two kinds are left.' },
      ],
    },
  ];
  await seedConversations(getE2EUser().email, [
    { conversationId, title: 'Plants', updatedAt: new Date() },
  ]);
  await seedMessages(getE2EUser().email, conversationId, messages);
  return conversationId;
}

async function remove(conversationId: string) {
  await deleteMessagesByConversation([conversationId]);
  await deleteConversations([conversationId]);
}

/** What the card could leave on the page around it. */
const surroundings = (page: Page) =>
  page.evaluate(() => {
    const { color, backgroundColor, fontFamily, fontSize } = getComputedStyle(document.body);
    const { className, dataset } = document.documentElement;
    return { color, backgroundColor, fontFamily, fontSize, className, mode: { ...dataset } };
  });

test.describe('the card for ClickHouse tools', () => {
  test('downloads Click UI when it is opened and leaves the page as it was @scenario:a-clickhouse-card-loads-click-ui-when-opened', async ({
    page,
  }) => {
    /** A chunk renamed in the build would leave the request filter matching nothing. */
    const built = readdirSync(ASSETS).filter((file) => CLICK_UI.test(`/assets/${file}`));
    expect(built.map((file) => path.extname(file)).sort()).toEqual(['.css', '.js']);

    const requested = recordClickUI(page);
    const conversationId = await seedQuery();
    try {
      await page.goto(`/c/${conversationId}`);
      const card = page.getByRole('button', { name: /run_select_query/ });
      await expect(card).toBeVisible();
      await expect(page.getByText('Two kinds are left.')).toBeVisible();
      expect(requested, 'a closed card must not fetch Click UI').toEqual([]);

      const before = await surroundings(page);
      await card.click();
      await page.getByRole('tab', { name: 'Result' }).click();
      const result = page.getByRole('tabpanel', { name: 'Result' });
      await expect(result.getByText('stock', { exact: true })).toBeVisible();
      await expect(result.getByText('Lavender', { exact: true })).toBeVisible();
      await expect(page.getByRole('tab', { name: 'Chart' })).toHaveCount(0);
      expect(requested.map((url) => path.extname(new URL(url).pathname)).sort()).toEqual([
        '.css',
        '.js',
      ]);
      expect(await surroundings(page)).toEqual(before);

      /* Click UI brings notifications of its own, and the key goes to those mounted last. */
      const notifications = page.getByRole('region', { name: 'Notifications (F8)' });
      await expect(notifications).toHaveCount(1);
      await page.keyboard.press('F8');
      await expect(notifications.getByRole('list')).toBeFocused();
    } finally {
      await remove(conversationId);
    }
  });

  test('reloads once for a newer build and then shows the output when Click UI cannot load @scenario:a-clickhouse-card-without-click-ui-shows-the-output', async ({
    page,
  }) => {
    await page.route(CLICK_UI, (route) => route.abort());
    const conversationId = await seedQuery();
    try {
      await page.goto(`/c/${conversationId}`);
      const card = page.getByRole('button', { name: /run_select_query/ });
      const reloaded = page.waitForEvent('load');
      await card.click();
      await reloaded;

      await card.click();
      await expect(page.getByText(/garden\.plants/)).toBeVisible();
      await expect(page.getByText(/Lavender/)).toBeVisible();
      await expect(page.getByText('Two kinds are left.')).toBeVisible();
    } finally {
      await remove(conversationId);
    }
  });
});
