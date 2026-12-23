import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { CDPSession, Page } from '@playwright/test';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import {
  MOCK_ENDPOINTS,
  sendMessage,
  uniqueName,
  messagesView,
  selectMockEndpoint,
} from '../helpers';
import { getE2EUser } from '../../../setup/user';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const FINGER = { x: 150, y: 420 };

type Reader = { top: number; distance: number };

/** The thread's own scroll container, found from the newest row up. */
const reader = (page: Page): Promise<Reader> =>
  messagesView(page)
    .locator('.message-render')
    .last()
    .evaluate((row) => {
      let node = row.parentElement;
      while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) {
        node = node.parentElement;
      }
      if (!node) throw new Error('The thread has no scroll container');
      return {
        top: node.scrollTop,
        distance: node.scrollHeight - node.scrollTop - node.clientHeight,
      };
    });

/** One finger on the glass. Each move is a real touch, so the browser does the scrolling. */
async function finger(page: Page) {
  const session: CDPSession = await page.context().newCDPSession(page);
  let y = FINGER.y;
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [FINGER] });
  return {
    async move(dy: number) {
      const steps = Math.max(4, Math.ceil(Math.abs(dy) / 12));
      const from = y;
      for (let step = 1; step <= steps; step++) {
        y = from + (dy * step) / steps;
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: FINGER.x, y }],
        });
      }
    },
    async lift() {
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await session.detach();
    },
  };
}

/** Opens a chat longer than the screen and leaves its next reply being written. */
async function startReply(page: Page): Promise<string> {
  const conversationId = randomUUID();
  const askId = randomUUID();
  const { email } = getE2EUser();
  await seedConversations(email, [
    { conversationId, title: 'Touch scrolling', updatedAt: new Date() },
  ]);
  await seedMessages(email, conversationId, [
    {
      messageId: askId,
      parentMessageId: NO_PARENT,
      text: 'Tell me something long.',
      isCreatedByUser: true,
      sender: 'User',
    },
    {
      messageId: randomUUID(),
      parentMessageId: askId,
      text: Array.from({ length: 30 }, (_, line) => `Earlier paragraph ${line + 1}.`).join('\n\n'),
      isCreatedByUser: false,
      sender: 'Mock Provider A',
    },
  ]);
  await page.goto(`/c/${conversationId}`, { timeout: 20000 });
  await expect(messagesView(page).getByText('Earlier paragraph 30.')).toBeVisible({
    timeout: 20000,
  });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  expect((await sendMessage(page, `E2E_SLOW_REPLY:${uniqueName('touch')}`)).ok()).toBe(true);
  /** Far enough in for the trip down to the new message to be over. */
  await expect(messagesView(page).getByText('chunk-035')).toBeVisible({ timeout: 15000 });
  expect((await reader(page)).distance).toBeLessThan(5);
  return conversationId;
}

/** Where the reader is once the browser has finished moving the thread, which is after the lift. */
async function atRest(page: Page): Promise<Reader> {
  let last = await reader(page);
  await expect(async () => {
    const previous = last.top;
    await page.waitForTimeout(150);
    last = await reader(page);
    expect(last.top).toBe(previous);
  }).toPass({ timeout: 5000 });
  return last;
}

const cleanUp = (id: string) =>
  Promise.all([deleteMessagesByConversation([id]), deleteConversations([id])]);

/** Text that arrives after this wraps onto new lines, so a followed thread has to move. */
const moreText = (page: Page, chunk: string) =>
  expect(messagesView(page).getByText(chunk)).toBeAttached({ timeout: 15000 });

test.describe('scrolling with a finger while a reply is written', () => {
  test('short drags up let go of the reply and stays let go @scenario:touch-short-drag-lets-go', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const id = await startReply(page);
    try {
      for (let drag = 0; drag < 2; drag++) {
        const touch = await finger(page);
        await touch.move(40);
        await touch.lift();
      }
      const left = await atRest(page);
      expect(left.distance).toBeGreaterThan(5);

      await moreText(page, 'chunk-110');
      expect(Math.abs((await reader(page)).top - left.top)).toBeLessThanOrEqual(2);
    } finally {
      await cleanUp(id);
    }
  });

  test('a finger settling back a little does not hand the reader to the reply @scenario:touch-settle-stays-let-go', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const id = await startReply(page);
    try {
      const touch = await finger(page);
      await touch.move(90);
      await touch.move(-15);
      await touch.lift();
      const left = await atRest(page);
      expect(left.distance).toBeGreaterThan(24);

      await moreText(page, 'chunk-110');
      expect(Math.abs((await reader(page)).top - left.top)).toBeLessThanOrEqual(2);
    } finally {
      await cleanUp(id);
    }
  });

  test('dragging down to the end follows the reply again @scenario:touch-end-follows-again', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const id = await startReply(page);
    try {
      const up = await finger(page);
      await up.move(80);
      await up.lift();
      expect((await reader(page)).distance).toBeGreaterThan(24);

      const down = await finger(page);
      await down.move(-380);
      await down.lift();
      const caught = await reader(page);

      await moreText(page, 'chunk-140');
      const later = await reader(page);
      expect(later.top).toBeGreaterThan(caught.top);
      expect(later.distance).toBeLessThan(40);
    } finally {
      await cleanUp(id);
    }
  });
});
