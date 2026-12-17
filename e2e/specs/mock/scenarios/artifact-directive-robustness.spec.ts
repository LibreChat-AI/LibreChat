import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import type { SeedMessage } from '../db';
import { messagesView } from '../helpers';

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';

const COMMA_ARTIFACT = [
  ':::artifact{identifier="demo", type="text/markdown", title="Demo Report"}',
  '````markdown',
  '# Results',
  '',
  'Everything rendered cleanly.',
  '````',
  ':::',
].join('\n');

const UNFENCED_BODY = [
  "import { useState } from 'react'",
  '',
  'export default function Counter() {',
  '  const [n, setN] = useState(2*3*4)',
  '  # not a heading',
  '  return <button onClick={() => setN(n + 1)}>{n}</button>',
  '}',
].join('\n');

const UNFENCED_ARTIFACT = [
  ':::artifact{identifier="counter", type="application/vnd.react", title="Counter"}',
  UNFENCED_BODY,
  ':::',
].join('\n');

test('comma-separated artifact attributes render an artifact card and open in the panel @scenario:comma-separated-artifact-renders-card-and-panel', async ({
  page,
}) => {
  const conversationId = randomUUID();
  const userEmail = getE2EUser().email;
  const message: SeedMessage = {
    messageId: randomUUID(),
    parentMessageId: ROOT_PARENT,
    text: COMMA_ARTIFACT,
    isCreatedByUser: false,
    sender: 'Assistant',
    model: 'mock-model-a',
  };

  try {
    await seedConversations(userEmail, [
      { conversationId, title: 'Comma artifact attributes', updatedAt: new Date() },
    ]);
    await seedMessages(userEmail, conversationId, [message]);
    await page.goto(`/c/${conversationId}`, { timeout: 15000 });

    const messages = messagesView(page);
    const row = messages.getByRole('button', {
      name: /^Open artifact: Demo Report/,
    });
    await expect(row).toHaveCount(1);
    await expect(messages.getByText(':::artifact', { exact: false })).toHaveCount(0);

    await row.click();
    const panel = page.locator('#artifact-viewer');
    await expect(panel).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('button', { name: 'Download Artifact', exact: true }).click(),
    ]);
    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const downloaded = await readFile(downloadPath!, 'utf8');
    expect(downloaded).toBe('# Results\n\nEverything rendered cleanly.\n');
  } finally {
    await deleteMessagesByConversation([conversationId]);
    await deleteConversations([conversationId]);
  }
});

test('unfenced artifact content preserves blank lines, emphasis characters, headings, and markup @scenario:unfenced-artifact-preserves-raw-lines', async ({
  page,
}) => {
  const conversationId = randomUUID();
  const userEmail = getE2EUser().email;
  const message: SeedMessage = {
    messageId: randomUUID(),
    parentMessageId: ROOT_PARENT,
    text: UNFENCED_ARTIFACT,
    isCreatedByUser: false,
    sender: 'Assistant',
    model: 'mock-model-a',
  };

  try {
    await seedConversations(userEmail, [
      { conversationId, title: 'Unfenced artifact content', updatedAt: new Date() },
    ]);
    await seedMessages(userEmail, conversationId, [message]);
    await page.goto(`/c/${conversationId}`, { timeout: 15000 });

    const messages = messagesView(page);
    const row = messages.getByRole('button', {
      name: /^Open artifact: Counter/,
    });
    await expect(row).toHaveCount(1);

    await row.click();
    const panel = page.locator('#artifact-viewer');
    await expect(panel).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('button', { name: 'Download Artifact', exact: true }).click(),
    ]);
    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const downloaded = await readFile(downloadPath!, 'utf8');
    expect(downloaded).toBe(`${UNFENCED_BODY}\n`);
  } finally {
    await deleteMessagesByConversation([conversationId]);
    await deleteConversations([conversationId]);
  }
});
