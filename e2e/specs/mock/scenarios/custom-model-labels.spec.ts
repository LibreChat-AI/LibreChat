import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  escapeRegExp,
  messagesView,
  modelSelectorTrigger,
  NEW_CHAT_PATH,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { openAgentBuilder } from '../agents.helpers';

const ENDPOINT = 'Mock Labelled';
const LABELLED_ID = 'mock-labelled-opus';
const LABELLED_NAME = 'Opus 4.8 Friendly';
const UNLABELLED_ID = 'mock-unlabelled-sonnet';

async function openEndpointModels(page: Page, endpoint: string) {
  await modelSelectorTrigger(page).click();
  await page.getByRole('treeitem', { name: endpoint }).click();
}

test.describe('custom endpoint model display labels', () => {
  test('a labelled custom model displays its label across selector, search, header, and attribution while sending the raw id @scenario:custom-model-label-renders-and-keeps-id-on-wire', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await openEndpointModels(page, ENDPOINT);

    const labelledOption = page.getByRole('option', {
      name: new RegExp(`^${escapeRegExp(LABELLED_NAME)}( Pin)?$`),
    });
    const unlabelledOption = page.getByRole('option', {
      name: new RegExp(`^${escapeRegExp(UNLABELLED_ID)}( Pin)?$`),
    });
    await expect(labelledOption).toBeVisible({ timeout: 10_000 });
    await expect(unlabelledOption).toBeVisible({ timeout: 10_000 });
    await expect(labelledOption).not.toContainText(LABELLED_ID);

    // Search by display label and by raw model id in the selector search field.
    const searchInput = page.locator('#model-search');
    await searchInput.fill('Opus 4.8 Friendly');
    await expect(labelledOption).toBeVisible({ timeout: 10_000 });

    await searchInput.fill(LABELLED_ID);
    await expect(labelledOption).toBeVisible({ timeout: 10_000 });
    await labelledOption.click();

    await expect(modelSelectorTrigger(page)).toContainText(LABELLED_NAME);
    await expect(modelSelectorTrigger(page)).not.toContainText(LABELLED_ID);

    // Confirm the raw model id stays on the wire when sending a message.
    let sentModel: string | undefined;
    const onRequest = (req: {
      url: () => string;
      method: () => string;
      postDataJSON: () => unknown;
    }) => {
      if (req.method() === 'POST' && req.url().includes('/api/agents/chat/')) {
        const body = req.postDataJSON() as { model?: string } | null;
        if (body?.model) {
          sentModel = body.model;
        }
      }
    };
    page.on('request', onRequest);
    try {
      await sendMessageAndWaitForCompletion(page, `Label wire check ${Date.now()}`);
    } finally {
      page.off('request', onRequest);
    }

    expect(sentModel).toBe(LABELLED_ID);
    await expect(messagesView(page)).toContainText(LABELLED_NAME);

    await page.reload();
    await expect(modelSelectorTrigger(page)).toContainText(LABELLED_NAME, { timeout: 15_000 });
    await expect(messagesView(page)).toContainText(LABELLED_NAME, { timeout: 15_000 });
  });

  test('an unlabelled custom model falls back to its raw model id @scenario:unlabelled-custom-model-falls-back-to-id', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await openEndpointModels(page, ENDPOINT);

    const unlabelledOption = page.getByRole('option', {
      name: new RegExp(`^${escapeRegExp(UNLABELLED_ID)}( Pin)?$`),
    });
    await expect(unlabelledOption).toBeVisible({ timeout: 10_000 });
    await unlabelledOption.click();

    await expect(modelSelectorTrigger(page)).toContainText(UNLABELLED_ID);
    await sendMessageAndWaitForCompletion(page, `Unlabelled fallback ${Date.now()}`);
    await expect(messagesView(page)).toContainText(UNLABELLED_ID);
  });

  test('the agent builder model picker shows the configured label for a custom endpoint @scenario:custom-model-label-in-agent-builder', async ({
    page,
  }) => {
    const form = await openAgentBuilder(page);
    const openModelPanel = form.locator('#provider');
    await expect(openModelPanel).toBeVisible({ timeout: 10_000 });
    await openModelPanel.click();

    const modelButton = form.getByTestId('model-field-button');
    await expect(modelButton).toBeVisible({ timeout: 10_000 });
    await modelButton.click();

    await page.getByRole('treeitem', { name: ENDPOINT }).click();
    const labelledOption = page.getByRole('option', {
      name: new RegExp(`^${escapeRegExp(LABELLED_NAME)}( Pin)?$`),
    });
    await expect(labelledOption).toBeVisible({ timeout: 10_000 });
    await labelledOption.click();

    await expect(modelButton).toContainText(LABELLED_NAME);
    await expect(modelButton).not.toContainText(LABELLED_ID);

    // Return to AgentConfig and confirm the summary button also displays the label.
    await form.getByRole('button', { name: 'Back' }).click();
    await expect(form.locator('#provider')).toContainText(LABELLED_NAME);
    await expect(form.locator('#provider')).not.toContainText(LABELLED_ID);
  });
});
