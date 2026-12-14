import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import type { SeedMessage } from '../db';
import {
  MOCK_ENDPOINTS,
  MOCK_REPLY_TEXT,
  NEW_CHAT_PATH,
  keepQueueLocal,
  messagesView,
  replyPrompt,
  replyText,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const SLOW_REPLY_LAST_CHUNK = 'chunk-159';
const CODE_DOWNLOAD_BASE = '/api/files/code/download/e2e-motion';

const messageInput = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
const duringRunSendButton = (page: Page) => page.getByTestId('during-run-send-button');
const queuedRows = (page: Page) => page.getByTestId('queued-message-row');
const messageTurns = (page: Page) => messagesView(page).locator('.message-render');

const uniqueLabel = (prefix: string) =>
  `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

async function establishConversation(page: Page, label: string) {
  const setup = await sendMessage(page, replyPrompt(label));
  expect(setup.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(replyText(label))).toBeVisible({ timeout: 30000 });
  await expect(page).toHaveURL(/\/c\/[0-9a-fA-F-]{36}$/, { timeout: 15000 });
}

async function startSlowRun(page: Page, label: string) {
  const run = await sendMessage(page, `E2E_SLOW_REPLY:${label}`);
  expect(run.ok()).toBeTruthy();
  await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 15000 });
}

async function typeDuringRun(page: Page, text: string) {
  const input = messageInput(page);
  await input.click();
  await input.fill(text);
  await expect(duringRunSendButton(page)).toBeVisible({ timeout: 5000 });
}

function attachmentMessages(conversationId: string): SeedMessage[] {
  const ask1 = randomUUID();
  const reply1 = randomUUID();
  const tc1 = `${reply1}-code`;
  const ask2 = randomUUID();
  const reply2 = randomUUID();
  const tc2 = `${reply2}-code`;
  const longJson = Array.from(
    { length: 40 },
    (_, index) => `  "row_${String(index + 1).padStart(2, '0')}": ${index * 3}`,
  ).join(',\n');

  const fileRec = (
    messageId: string,
    toolCallId: string,
    filename: string,
    extra: Record<string, unknown> = {},
  ) => {
    const fileId = randomUUID();
    return {
      file_id: fileId,
      filename,
      filepath: `${CODE_DOWNLOAD_BASE}/${fileId}`,
      type: 'execute_code',
      source: 'local',
      bytes: 2048,
      messageId,
      conversationId,
      toolCallId,
      status: 'ready',
      ...extra,
    };
  };

  return [
    {
      messageId: ask1,
      parentMessageId: NO_PARENT,
      text: 'Produce single file and long JSON output.',
      isCreatedByUser: true,
      sender: 'User',
    },
    {
      messageId: reply1,
      parentMessageId: ask1,
      text: '',
      isCreatedByUser: false,
      sender: 'Assistant',
      model: 'mock-model-a',
      content: [
        {
          type: 'tool_call',
          tool_call: { id: tc1, name: 'execute_code', args: '{}', output: 'ok', progress: 1 },
        },
        { type: 'text', text: 'Single archive and inline JSON are ready.' },
      ],
      attachments: [
        fileRec(reply1, tc1, 'summary-report.zip'),
        fileRec(reply1, tc1, 'metrics.json', {
          filepath: '',
          text: `{\n${longJson}\n}`,
        }),
      ],
    },
    {
      messageId: ask2,
      parentMessageId: reply1,
      text: 'Export grouped archives and start deferred preview.',
      isCreatedByUser: true,
      sender: 'User',
    },
    {
      messageId: reply2,
      parentMessageId: ask2,
      text: '',
      isCreatedByUser: false,
      sender: 'Assistant',
      model: 'mock-model-a',
      content: [
        {
          type: 'tool_call',
          tool_call: { id: tc2, name: 'execute_code', args: '{}', output: 'ok', progress: 1 },
        },
        { type: 'text', text: 'Grouped archives and pending preview are attached.' },
      ],
      attachments: [
        fileRec(reply2, tc2, 'bundle-a.zip'),
        fileRec(reply2, tc2, 'bundle-b.zip'),
        fileRec(reply2, tc2, 'slides.pptx', {
          type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          status: 'pending',
        }),
      ],
    },
  ];
}

test.describe('steering queue and attachment settle motion', () => {
  test('steering queue inserts, reorders, cancels, and drains during streaming without layout animation @scenario:steering-queue-streams-without-layout-motion', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.addInitScript(() => {
      localStorage.setItem('duringRunDefaultAction', JSON.stringify('queue'));
    });

    const label = uniqueLabel('queue-motion');
    const firstText = `First queued turn ${label}`;
    const secondText = `Second queued turn ${label}`;
    const thirdText = `Third queued turn ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await establishConversation(page, `${label}-setup`);
    await startSlowRun(page, label);
    await keepQueueLocal(page);

    await typeDuringRun(page, firstText);
    await messageInput(page).press('Enter');
    await expect(queuedRows(page)).toHaveCount(1, { timeout: 10000 });

    await typeDuringRun(page, secondText);
    await messageInput(page).press('Enter');
    await expect(queuedRows(page)).toHaveCount(2, { timeout: 10000 });

    // Neither the rail nor rows animate height or Framer Motion transform projection inline.
    const inlineMotion = await page.evaluate(() => {
      const rail = document.querySelector('[data-queue-rail="true"]') as HTMLElement | null;
      const rows = Array.from(
        document.querySelectorAll('[data-testid="queued-message-row"]'),
      ) as HTMLElement[];
      return {
        railHeight: rail?.style.height ?? '',
        railTransform: rail?.style.transform ?? '',
        rowInlineStyles: rows.map((row) => ({
          height: row.style.height,
          transform: row.style.transform,
          willChange: getComputedStyle(row).willChange,
        })),
      };
    });
    expect(inlineMotion.railHeight).toBe('');
    expect(inlineMotion.railTransform).toBe('');
    for (const style of inlineMotion.rowInlineStyles) {
      expect(style.height).toBe('');
      expect(style.transform).toBe('');
      expect(style.willChange).toBe('auto');
    }

    // One-shot entrance markers clear cleanly once settled.
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            railEntering: document.querySelector('[data-queue-enter="true"]') != null,
            rowEntering: document.querySelector('[data-queue-row-enter="true"]') != null,
          })),
        { timeout: 3000 },
      )
      .toEqual({ railEntering: false, rowEntering: false });

    // Keyboard reorder preserves grip focus, live announcement, and triggers no replay/projection.
    const firstGrip = queuedRows(page).first().getByTestId('queued-message-grip');
    /** Enabled once every row it would pass is local, after the enqueue is refused. */
    await expect(firstGrip).toHaveAttribute('aria-disabled', 'false');
    await firstGrip.press('ArrowDown');
    await expect(queuedRows(page).first()).toContainText(secondText);

    const reorderState = await page.evaluate(() => {
      const rows = Array.from(
        document.querySelectorAll('[data-testid="queued-message-row"]'),
      ) as HTMLElement[];
      const status = document
        .querySelector('[data-queue-rail="true"]')
        ?.querySelector('[role="status"]');
      return {
        activeTestId: document.activeElement?.getAttribute('data-testid') ?? null,
        announcement: status?.textContent ?? '',
        anyEntering: rows.some((row) => row.hasAttribute('data-queue-row-enter')),
        anyInlineTransform: rows.some((row) => row.style.transform !== ''),
      };
    });
    expect(reorderState.activeTestId).toBe('queued-message-grip');
    expect(reorderState.announcement).toBe('Moved to 2 of 2');
    expect(reorderState.anyEntering).toBe(false);
    expect(reorderState.anyInlineTransform).toBe(false);

    // Removing a row restores its text to the composer without leaving a ghost row.
    await queuedRows(page).nth(1).getByTestId('queued-message-remove').click();
    await expect(queuedRows(page)).toHaveCount(1, { timeout: 10000 });
    await expect(messageInput(page)).toHaveValue(firstText);

    // Under reduced motion, appending a row starts settled with no entrance attribute.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await typeDuringRun(page, thirdText);
    await messageInput(page).press('Enter');
    await expect(queuedRows(page)).toHaveCount(2, { timeout: 10000 });
    const reducedState = await page.evaluate(() => ({
      railEntering: document.querySelector('[data-queue-enter="true"]') != null,
      rowEntering: document.querySelector('[data-queue-row-enter="true"]') != null,
    }));
    expect(reducedState).toEqual({ railEntering: false, rowEntering: false });
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Stream completion drains queued rows in their visible order.
    await expect(messagesView(page).getByText(SLOW_REPLY_LAST_CHUNK)).toBeVisible({
      timeout: 20000,
    });
    await expect(queuedRows(page)).toHaveCount(0, { timeout: 60000 });
    await expect(messageTurns(page)).toHaveCount(8, { timeout: 45000 });
    await expect(messageTurns(page).nth(4)).toContainText(secondText);
    await expect(messageTurns(page).nth(5)).toContainText(MOCK_REPLY_TEXT, { timeout: 30000 });
    await expect(messageTurns(page).nth(6)).toContainText(thirdText);
    await expect(messageTurns(page).nth(7)).toContainText(MOCK_REPLY_TEXT, { timeout: 30000 });
  });

  test('attachments settle without permanent layer hints, ignore post-settle font/expand changes, and honor reduced motion @scenario:attachment-settle-releases-layer-and-honors-reduced-motion', async ({
    page,
  }) => {
    test.setTimeout(90000);
    const conversationId = randomUUID();
    const { email } = getE2EUser();
    await seedConversations(email, [
      { conversationId, title: 'Attachment settle motion', updatedAt: new Date() },
    ]);
    await seedMessages(email, conversationId, attachmentMessages(conversationId));

    try {
      await page.goto(`/c/${conversationId}`, { timeout: 15000 });
      const view = messagesView(page);
      const settles = view.locator('.attachment-settle');
      await expect(settles.first()).toBeVisible({ timeout: 15000 });

      // Final settled state has zero data-settle, zero permanent will-change, and zero active transitions.
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const nodes = Array.from(document.querySelectorAll('.attachment-settle'));
              return {
                count: nodes.length,
                stillSettling: nodes.filter((node) => node.hasAttribute('data-settle')).length,
                willChangeActive: nodes.filter(
                  (node) => getComputedStyle(node).willChange !== 'auto',
                ).length,
                activeTransition: nodes.filter(
                  (node) => getComputedStyle(node).transitionDuration !== '0s',
                ).length,
                opacityBelowOne: nodes.filter(
                  (node) => parseFloat(getComputedStyle(node).opacity) < 1,
                ).length,
              };
            }),
          { timeout: 5000 },
        )
        .toEqual({
          count: 5,
          stillSettling: 0,
          willChangeActive: 0,
          activeTransition: 0,
          opacityBelowOne: 0,
        });

      // Post-settle font scale change and text/group expansion produce zero settle transitions.
      const preBeforeWidth = await view
        .locator('pre')
        .first()
        .evaluate((el) => el.getBoundingClientRect().width);
      const fontSpuriousAnims = await page.evaluate(() => {
        document.documentElement.style.setProperty('--markdown-font-size', '1.25rem');
        return new Promise<string[]>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const names = document
                .getAnimations()
                .filter((anim) => {
                  const target = (anim.effect as KeyframeEffect | null)?.target;
                  return (
                    target instanceof Element && target.classList.contains('attachment-settle')
                  );
                })
                .map((anim) => anim.constructor.name);
              document.documentElement.style.removeProperty('--markdown-font-size');
              resolve(names);
            });
          });
        });
      });
      expect(fontSpuriousAnims).toEqual([]);
      const preAfterWidth = await view
        .locator('pre')
        .first()
        .evaluate((el) => el.getBoundingClientRect().width);
      expect(Math.abs(preAfterWidth - preBeforeWidth)).toBeLessThanOrEqual(1);

      // Expanding the grouped files and overflowing text attachment preserves stability.
      await view.getByRole('button', { name: 'Show 2 files' }).click();
      await expect(view.getByRole('button', { name: 'Hide 2 files' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      const showAll = view.getByRole('button', { name: 'Show all' });
      await showAll.click();
      await expect(view.getByRole('button', { name: 'Collapse' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );

      // Under reduced motion, attachments mount immediately settled with zero running animations.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
      await page.goto(`/c/${conversationId}`, { timeout: 15000 });
      await expect(view.locator('.attachment-settle').first()).toBeVisible({ timeout: 15000 });

      const reducedSnapshot = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('.attachment-settle'));
        const runningSettleAnims = document.getAnimations().filter((anim) => {
          const target = (anim.effect as KeyframeEffect | null)?.target;
          return (
            target instanceof Element &&
            target.classList.contains('attachment-settle') &&
            anim.playState === 'running'
          );
        }).length;
        const spinningLoaders = document.getAnimations().filter((anim) => {
          const target = (anim.effect as KeyframeEffect | null)?.target;
          return (
            target instanceof Element &&
            target.tagName.toLowerCase() === 'svg' &&
            target.closest('.attachment-settle') != null &&
            anim.playState === 'running'
          );
        }).length;
        return {
          count: nodes.length,
          withDataSettle: nodes.filter((node) => node.hasAttribute('data-settle')).length,
          willChangeActive: nodes.filter((node) => getComputedStyle(node).willChange !== 'auto')
            .length,
          opacityBelowOne: nodes.filter((node) => parseFloat(getComputedStyle(node).opacity) < 1)
            .length,
          runningSettleAnims,
          spinningLoaders,
        };
      });
      expect(reducedSnapshot).toEqual({
        count: 5,
        withDataSettle: 0,
        willChangeActive: 0,
        opacityBelowOne: 0,
        runningSettleAnims: 0,
        spinningLoaders: 0,
      });
    } finally {
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }
  });
});
