import { expect, test } from '@playwright/test';
import {
  uniqueName,
  messagesView,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  enableFileSearch,
  resetProvisioning,
  selectMockEndpoint,
  uploadViaUnifiedButton,
  sendMessageAndWaitForCompletion,
} from '../helpers';

test.afterEach(({ page }) => resetProvisioning(page));

test('a file that only tools open is named on the message that brought it @scenario:tool-file-named-on-its-message', async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  await resetProvisioning(page);
  await enableFileSearch(page);

  const names = [`${uniqueName('north')}.csv`, `${uniqueName('west')}.csv`];
  for (const name of names) {
    const file = { name, mimeType: 'text/csv', content: 'order,total\n1,30\n' };
    expect((await uploadViaUnifiedButton(page, file)).ok()).toBeTruthy();
    await sendMessageAndWaitForCompletion(page, 'How much is this order?');
  }

  /** In quotes the name stands on a message only: the list of the search tool has none. */
  for (const name of names) {
    await sendMessageAndWaitForCompletion(page, `E2E_ASSERT_HISTORY:"${name}"`);
    await expect(
      messagesView(page).getByText(`E2E history assertion present: "${name}"`),
    ).toBeVisible({ timeout: 30000 });
  }
});
