import { expect, test } from '@playwright/test';
import {
  replyText,
  replyPrompt,
  sendMessage,
  messagesView,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
} from '../helpers';

test('a message is still sent and shown after one endpoint refuses its requests @scenario:message-shows-after-a-refused-request', async ({
  page,
}) => {
  test.setTimeout(90_000);
  /** As a proxy in front of one endpoint would: sign-in and token refresh keep working. */
  await page.route(/\/api\/tags(\?.*)?$/, (route) =>
    route.fulfill({ status: 401, json: { message: 'Unauthorized' } }),
  );
  let refusals = 0;
  page.on('response', (response) => {
    if (response.status() === 401 && response.url().includes('/api/tags')) {
      refusals += 1;
    }
  });

  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await sendMessage(page, replyPrompt('before'));
  await expect(messagesView(page).getByText(replyText('before'))).toBeVisible();
  /** The query is given up after four attempts, each refused twice across a token refresh. */
  await expect.poll(() => refusals, { timeout: 30_000 }).toBeGreaterThanOrEqual(8);

  await sendMessage(page, replyPrompt('after'));

  await expect(messagesView(page).getByText(replyPrompt('after'))).toBeVisible();
  await expect(messagesView(page).getByText(replyText('after'))).toBeVisible();
});
