import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from './db';
import { getAccessToken, requestJson } from './helpers';
import { getE2EUser } from '../../setup/user';

/** Long enough to be mounted progressively, which is what a print has to complete. */
const MESSAGE_COUNT = 60;
const ROOT = '00000000-0000-0000-0000-000000000000';

const marker = (index: number) => `PRINTMARK${String(index).padStart(3, '0')}`;

/** Extra content per message index; each ends in a word only a whole print can contain. */
const EXTRAS: Record<number, string> = {
  2: `\`\`\`js\nconst wide = '${'x'.repeat(260)} CODETAIL';\n\`\`\``,
  3: `${Array.from({ length: 60 }, (_, line) => `pasted line ${line}`).join('\n')}\nPASTEDTAIL`,
  4: '```mermaid\ngraph TD\n  A[DiagramStart] --> B[DiagramEnd]\n```',
  6: `| ${Array.from({ length: 12 }, (_, i) => `column heading ${i}`).join(' | ')} | TABLETAIL |\n| ${'--- | '.repeat(13)}\n| ${Array.from({ length: 13 }, () => 'cell value').join(' | ')} |`,
  8: '![print figure](/assets/logo.svg)',
};

function buildMessages() {
  let parentMessageId = ROOT;
  return Array.from({ length: MESSAGE_COUNT }, (_, offset) => {
    const index = offset + 1;
    const isCreatedByUser = index % 2 === 1;
    const messageId = randomUUID();
    const extra = EXTRAS[index] ?? '';
    const message = {
      messageId,
      parentMessageId,
      isCreatedByUser,
      sender: isCreatedByUser ? 'User' : 'Assistant',
      text: `${marker(index)} is message ${index} of the printed chat.\n\n${extra}`,
    };
    parentMessageId = messageId;
    return message;
  });
}

async function pdfText(pdf: Buffer): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const document = await getDocument({ data: new Uint8Array(pdf) }).promise;
  const pages: string[] = [];
  for (let number = 1; number <= document.numPages; number++) {
    const content = await (await document.getPage(number)).getTextContent();
    pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(''));
  }
  return pages.join('\n');
}

/** The print dialog's defaults: A4 with margins, narrow enough to be a phone's width. */
const printPage = (page: Page) =>
  page.pdf({ format: 'A4', margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } });

const printedMarkers = (text: string) =>
  Array.from({ length: MESSAGE_COUNT }, (_, offset) => marker(offset + 1)).filter((value) =>
    text.includes(value),
  ).length;

/** Every row mounted, and the diagram drawn. */
async function waitForThread(page: Page) {
  await expect(page.locator('.message-render')).toHaveCount(MESSAGE_COUNT, { timeout: 30_000 });
  await expect(page.locator('img[alt="Mermaid diagram"]')).toBeAttached({ timeout: 30_000 });
}

/** What the reader has in front of them: sidebar width, scroll position and appearance. */
const readScreen = (page: Page, testId: string) =>
  page.evaluate((id) => {
    const view = document.querySelector(`[data-testid="${id}"]`);
    const scroller = Array.from(view?.querySelectorAll('*') ?? []).find(
      (element) =>
        element.scrollHeight > element.clientHeight &&
        /auto|scroll/.test(getComputedStyle(element).overflowY),
    );
    return {
      chatList: document.querySelector('aside')?.getBoundingClientRect().width ?? null,
      scrollTop: scroller?.scrollTop ?? null,
      scrollHeight: scroller?.scrollHeight ?? null,
      theme: document.documentElement.className,
    };
  }, testId);

test.describe('printing a chat', () => {
  const conversationId = randomUUID();

  test.beforeAll(async () => {
    const { email } = getE2EUser();
    await seedConversations(email, [
      { conversationId, title: 'Printing fixture', updatedAt: new Date() },
    ]);
    await seedMessages(email, conversationId, buildMessages());
  });

  test.afterAll(async () => {
    await deleteConversations([conversationId]);
    await deleteMessagesByConversation([conversationId]);
  });

  test('prints every message of a long chat and leaves the screen as it was @scenario:print-long-chat', async ({
    page,
  }) => {
    await page.goto(`/c/${conversationId}`);
    await waitForThread(page);
    const before = await readScreen(page, 'messages-view');

    const text = await pdfText(await printPage(page));

    expect(printedMarkers(text)).toBe(MESSAGE_COUNT);
    for (const tail of ['CODETAIL', 'PASTEDTAIL', 'TABLETAIL']) {
      expect(text).toContain(tail);
    }
    await expect.poll(() => readScreen(page, 'messages-view')).toEqual(before);
  });

  test('prints every message of a shared chat @scenario:print-shared-chat', async ({ page }) => {
    await page.goto(`/c/${conversationId}`);
    await expect(page.locator('.message-render').first()).toBeAttached({ timeout: 30_000 });
    const token = await getAccessToken(page);
    const share = await requestJson<{ shareId: string }>(page, {
      path: `/api/share/${conversationId}`,
      method: 'POST',
      token,
      body: {},
    });

    await page.goto(`/share/${share.shareId}`);
    await waitForThread(page);

    const text = await pdfText(await printPage(page));

    expect(printedMarkers(text)).toBe(MESSAGE_COUNT);
    expect(text).toContain('PASTEDTAIL');
  });
});
