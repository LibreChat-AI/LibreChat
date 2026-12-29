import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  uniqueName,
  messagesView,
  RAG_API_BASE,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  enableFileSearch,
  resetProvisioning,
  selectMockEndpoint,
  uploadViaUnifiedButton,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { withMongo } from '../db';

/** What the search tool returned to the model for `label`, as saved with the answer. */
const readSearch = (label: string) =>
  withMongo(async (db) => {
    const answer = await db
      .collection('messages')
      .findOne({ 'content.text': `E2E file_search complete: ${label}` });
    return JSON.stringify(answer?.content ?? null);
  });

async function attach(page: Page, name: string) {
  const file = { name, mimeType: 'text/csv', content: 'clause,notice\ntermination,30 days\n' };
  expect((await uploadViaUnifiedButton(page, file)).ok()).toBeTruthy();
}

test.beforeEach(async ({ page }) => {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  await resetProvisioning(page);
  await page.request.post(`${RAG_API_BASE}/__debug/embed`, { data: { mode: 'refuse' } });
  await enableFileSearch(page);
});

test.afterEach(({ page }) => resetProvisioning(page));

test('a search covers the other files and names the one that could not be indexed @scenario:file-search-refused-file-named', async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const good = `${uniqueName('contract')}.csv`;
  const refused = `${uniqueName('refused')}.csv`;
  await attach(page, good);
  await attach(page, refused);

  /** The next turn tries the refused file again and still searches the rest. */
  for (let turn = 0; turn < 2; turn++) {
    const label = uniqueName('rag-hit');
    await sendMessageAndWaitForCompletion(page, `E2E_FILE_SEARCH:${label}`);
    const saved = await readSearch(label);
    expect(saved).toContain('Either party may terminate');
    expect(saved).toMatch(new RegExp(`were not searched: .*${refused}`));
    expect(saved).not.toContain('This tool was not run');
  }

  const view = messagesView(page);
  await view
    .getByRole('button', { name: /searched your files/i })
    .last()
    .click();
  await expect(view.getByRole('button', { name: `Preview: ${good}` }).last()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('searched-others.png') });
});

test('a search does not run when its only file could not be indexed @scenario:file-search-refused-only-file', async ({
  page,
}) => {
  test.setTimeout(120000);
  const refused = `${uniqueName('refused')}.csv`;
  await attach(page, refused);
  const label = uniqueName('rag-hit');
  await sendMessageAndWaitForCompletion(page, `E2E_FILE_SEARCH:${label}`);
  expect(await readSearch(label)).toMatch(new RegExp(`This tool was not run\\..*${refused}`));
});
