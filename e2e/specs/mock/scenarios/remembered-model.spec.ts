import { expect, test } from '@playwright/test';
import { sendMessage, NEW_CHAT_PATH, modelSelectorTrigger } from '../helpers';

test('new chat replaces an unavailable remembered model @scenario:remembered-model', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const endpoint = 'Mock Provider C';
    const model = 'Previous choice';
    localStorage.setItem('lastConversationSetup_0', JSON.stringify({ endpoint, model }));
    localStorage.setItem('lastSelectedModel', JSON.stringify({ [endpoint]: model }));
  });
  await page.goto(NEW_CHAT_PATH);
  await expect(modelSelectorTrigger(page)).toContainText('mock-model-c');
  const response = await sendMessage(page, 'Check the restored selection');
  expect(response.request().postDataJSON().model).toBe('mock-model-c');
});
