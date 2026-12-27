import { expect, test } from '@playwright/test';
import {
  sendMessage,
  uniqueName,
  replyPrompt,
  messagesView,
  CODE_API_BASE,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  resetProvisioning,
  enableCodeInterpreter,
  uploadViaUnifiedButton,
  sendMessageAndWaitForCompletion,
} from '../helpers';

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

/** Two providers whose uploads leave the destination open, so the code tool gets the file. */
const providers = [MOCK_ENDPOINTS[1], { label: 'Mock Provider C', model: 'mock-model-c' }];

for (const endpoint of providers) {
  test(`a file the code service refuses is not blamed on ${endpoint.label}`, async ({ page }) => {
    test.setTimeout(180000);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await selectMockEndpoint(page, endpoint);
    await resetProvisioning(page);
    await enableCodeInterpreter(page);

    const older = `${uniqueName('older')}.csv`;
    const refused = `${uniqueName('refused')}.csv`;
    const rule = await page.request.post(`${CODE_API_BASE}/__debug/fail-uploads`, {
      data: { filename: refused, status: 500, persistent: true },
    });
    expect(rule.ok()).toBeTruthy();

    const file = { mimeType: 'text/csv', content: 'k,v\na,1\n' };
    expect((await uploadViaUnifiedButton(page, { ...file, name: older })).ok()).toBeTruthy();
    await sendMessageAndWaitForCompletion(page, replyPrompt('first turn'));
    expect((await uploadViaUnifiedButton(page, { ...file, name: refused })).ok()).toBeTruthy();
    await sendMessage(page, `E2E_EXEC_UPLOADED:${refused}`);

    const messages = messagesView(page);
    await expect(messages.getByText(/could not be handed to the code tool/)).toBeVisible({
      timeout: 60000,
    });
    await expect(messages.getByText(/could not complete this request/)).toHaveCount(0);
    await expect(messages.getByText(/Failed to provision/)).toHaveCount(0);
    for (const name of [
      'Retry without older files',
      'Retry without files',
      'Branch without files',
    ]) {
      await expect(messages.getByRole('button', { name, exact: true })).toBeVisible();
    }

    /** The same words after a reload, from what was saved. */
    await page.reload();
    await expect(messages.getByText(/could not be handed to the code tool/)).toBeVisible({
      timeout: 30000,
    });
    await expect(messages.getByText(/could not complete this request/)).toHaveCount(0);
  });
}
