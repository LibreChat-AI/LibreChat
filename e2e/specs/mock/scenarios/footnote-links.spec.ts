import { randomUUID } from 'node:crypto';
import {
  deleteMessagesByConversation,
  deleteConversations,
  seedConversations,
  seedMessages,
} from '../db';
import { getAccessToken, messagesView, NEW_CHAT_PATH } from '../helpers';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const FILLER = Array.from(
  { length: 14 },
  (_, index) => `Filler paragraph ${index + 1} with enough vertical spacing to require scrolling.`,
).join('\n\n');

const FIRST_ANSWER = ['First reply claim[^1].', '', '[^1]: First reply footnote detail.'].join(
  '\n',
);

const SECOND_ANSWER = [
  '## Overview',
  '',
  'Second reply claim[^1], see [External docs](https://example.com/docs) or [Missing section](#does-not-exist).',
  '',
  FILLER,
  '',
  'Return to [Jump to Overview](#overview).',
  '',
  '[^1]: Second reply footnote detail.',
].join('\n');

test.describe('markdown footnote and in-page links', () => {
  test('jumps inside the own answer in-tab, keeps focus and URL, and preserves external links @scenario:markdown-footnote-in-page-jump', async ({
    context,
    page,
  }) => {
    const conversationId = randomUUID();
    const q1 = randomUUID();
    const a1 = randomUUID();
    const q2 = randomUUID();
    const a2 = randomUUID();
    const email = getE2EUser().email;

    await context.route('https://example.com/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><title>External Control</title><h1>External Control</h1>',
      }),
    );

    await seedConversations(email, [
      { conversationId, title: 'Footnote links', updatedAt: new Date() },
    ]);
    await seedMessages(email, conversationId, [
      {
        messageId: q1,
        parentMessageId: ROOT_PARENT,
        text: 'First question',
        isCreatedByUser: true,
        sender: 'User',
      },
      {
        messageId: a1,
        parentMessageId: q1,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
        content: [{ type: 'text', text: FIRST_ANSWER }],
      },
      {
        messageId: q2,
        parentMessageId: a1,
        text: 'Second question',
        isCreatedByUser: true,
        sender: 'User',
      },
      {
        messageId: a2,
        parentMessageId: q2,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
        content: [{ type: 'text', text: SECOND_ANSWER }],
      },
    ]);

    try {
      await page.goto(`/c/${conversationId}`);
      const secondAnswer = messagesView(page).locator(`[id="${a2}"] .markdown`).first();
      const fnRef = secondAnswer.locator('a[data-footnote-ref]').first();
      const fnBack = secondAnswer.locator('a[data-footnote-backref]').first();
      const fnItem = secondAnswer.locator('li[id="user-content-fn-1"]').first();
      const overviewHeading = secondAnswer.getByRole('heading', { level: 2, name: 'Overview' });
      const scrollButton = page
        .getByRole('button', { name: 'Scroll to bottom' })
        .and(page.locator(':not([data-msg-id])'));

      await expect(fnRef).toBeVisible();
      await expect(fnRef).toHaveAttribute('id', 'user-content-fnref-1');
      await expect(fnRef).not.toHaveAttribute('target', /.+/);
      await expect(fnBack).not.toHaveAttribute('target', /.+/);

      const resolvedHref = await fnRef.evaluate((el: HTMLAnchorElement) => el.href);
      expect(resolvedHref).toContain(`/c/${conversationId}#user-content-fn-1`);

      /* Plain click jumps to this answer's own footnote in the same tab. */
      await fnRef.click();
      await expect(page).toHaveURL(new RegExp(`/c/${conversationId}$`));
      expect(context.pages()).toHaveLength(1);
      await expect(fnItem).toBeFocused();
      await expect(fnItem).toBeInViewport();
      await expect(scrollButton).toHaveCount(0);

      /* Keyboard Enter on the back arrow returns focus to this answer's own reference. */
      await fnBack.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp(`/c/${conversationId}$`));
      expect(context.pages()).toHaveLength(1);
      await expect(fnRef).toBeFocused();
      await expect(fnRef).toBeInViewport();
      await expect(fnItem).not.toHaveAttribute('tabindex', /.+/);
      await expect(scrollButton).toBeVisible();

      /* Existing heading link scrolls and focuses; missing heading link stays in place. */
      await secondAnswer.getByRole('link', { name: 'Jump to Overview' }).click();
      await expect(overviewHeading).toBeFocused();
      await expect(overviewHeading).toBeInViewport();

      await secondAnswer.getByRole('link', { name: 'Missing section' }).click();
      await expect(page).toHaveURL(new RegExp(`/c/${conversationId}$`));
      expect(context.pages()).toHaveLength(1);

      /* Ctrl+click opens the current chat URL with the hash, never the start page. */
      const [ctrlTab] = await Promise.all([
        context.waitForEvent('page'),
        fnRef.click({ modifiers: ['ControlOrMeta'] }),
      ]);
      await ctrlTab.waitForLoadState('domcontentloaded').catch(() => undefined);
      expect(ctrlTab.url()).toContain(`/c/${conversationId}`);
      await ctrlTab.close();

      /* External links keep opening in a new tab. */
      const externalLink = secondAnswer.getByRole('link', { name: 'External docs' });
      await expect(externalLink).toHaveAttribute('target', '_blank');
      const [extTab] = await Promise.all([context.waitForEvent('page'), externalLink.click()]);
      await extTab.waitForLoadState('domcontentloaded').catch(() => undefined);
      expect(extTab.url()).toBe('https://example.com/docs');
      await extTab.close();

      /* Share page keeps footnote jumps scoped to the clicked answer as well. */
      await page.goto(NEW_CHAT_PATH);
      const token = await getAccessToken(page);
      const shareRes = await page.request.post(`/api/share/${conversationId}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: {},
      });
      expect(shareRes.ok()).toBeTruthy();
      const { shareId } = (await shareRes.json()) as { shareId: string };
      await page.goto(`/share/${shareId}`);

      const sharedAnswer = page.locator('[data-testid="messages-view"] .markdown').last();
      const sharedRef = sharedAnswer.locator('a[data-footnote-ref]').first();
      const sharedBack = sharedAnswer.locator('a[data-footnote-backref]').first();
      const sharedItem = sharedAnswer.locator('li[id="user-content-fn-1"]').first();
      await expect(sharedRef).toBeVisible();
      await sharedRef.click();
      await expect(page).toHaveURL(new RegExp(`/share/${shareId}$`));
      expect(context.pages()).toHaveLength(1);
      await expect(sharedItem).toBeFocused();
      await sharedBack.click();
      await expect(sharedRef).toBeFocused();
    } finally {
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }
  });
});
