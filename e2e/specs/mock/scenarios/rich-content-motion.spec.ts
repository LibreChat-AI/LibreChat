import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { SeedMessage } from '../db';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import {
  seedMessages,
  seedConversations,
  deleteConversations,
  deleteMessagesByConversation,
} from '../db';
import { expect, test, unroute } from '../fixtures';
import { getE2EUser } from '../../../setup/user';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const MATH_CHUNK = /\/assets\/math-katex\.[^/]+\.js$/;
const HIGHLIGHT_CHUNK = /\/assets\/markdown_highlight\.[^/]+\.js$/;

/** A service worker cache would bypass routes that hold or observe lazy chunks. */
test.use({ serviceWorkers: 'block' });

async function setLegacyHtmlPolicy(page: Page, legacyHtmlEnabled: boolean): Promise<void> {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { mcpApps?: Record<string, unknown> };
    await route.fulfill({
      response,
      json: {
        ...config,
        mcpApps: {
          ...config.mcpApps,
          enabled: true,
          legacyHtmlEnabled,
        },
      },
    });
  });
}

async function seedCarouselConversation(
  count: number,
  options: { rtl?: boolean } = {},
): Promise<{ conversationId: string; messageId: string }> {
  const conversationId = randomUUID();
  const userMessageId = randomUUID();
  const messageId = randomUUID();
  const ids: string[] = [];
  const resources = Array.from({ length: count }, (_, index) => {
    const id = `card${index + 1}`;
    ids.push(id);
    return {
      resourceId: id,
      uri: `ui://e2e-carousel/${id}`,
      mimeType: 'text/html',
      text: `<!doctype html><html><body style="margin:0;padding:12px;font-family:sans-serif;height:300px;box-sizing:border-box;"><h3>Card ${index + 1}</h3></body></html>`,
      toolName: `carousel_card_${index + 1}`,
      serverName: 'e2e-carousel',
    };
  });

  const text = options.rtl
    ? `بطاقات الموارد \\ui{${ids.join(',')}}\n\nنهاية العرض.`
    : `Here are the cards:\n\n\\ui{${ids.join(',')}}\n\nCarousel footer text.`;

  const messages = [
    {
      messageId: userMessageId,
      conversationId,
      parentMessageId: NO_PARENT,
      isCreatedByUser: true,
      sender: 'User',
      text: `Show ${count} carousel cards.`,
    },
    {
      messageId,
      conversationId,
      parentMessageId: userMessageId,
      isCreatedByUser: false,
      sender: 'Assistant',
      text,
      attachments: [
        {
          type: 'ui_resources',
          messageId,
          conversationId,
          ui_resources: resources,
        },
      ],
    },
  ] as SeedMessage[];

  await seedConversations(getE2EUser().email, [
    { conversationId, title: `Carousel ${count}`, updatedAt: new Date() },
  ]);
  await seedMessages(getE2EUser().email, conversationId, messages);
  return { conversationId, messageId };
}

async function seedMathConversation(): Promise<{ conversationId: string; messageId: string }> {
  const conversationId = randomUUID();
  const userMessageId = randomUUID();
  const messageId = randomUUID();
  const text = [
    'Inline $E = mc^2$ and $\\ce{H2O}$ above a display integral:',
    '',
    '$$',
    '\\int_{0}^{\\infty} \\frac{x^3}{e^x - 1}\\,dx = \\frac{\\pi^4}{15}',
    '$$',
    '',
    'ANCHOR_BELOW_DISPLAY_MATH: verifies stable layout while KaTeX loads.',
  ].join('\n');

  const messages = [
    {
      messageId: userMessageId,
      conversationId,
      parentMessageId: NO_PARENT,
      isCreatedByUser: true,
      sender: 'User',
      text: 'Show the integral.',
    },
    {
      messageId,
      conversationId,
      parentMessageId: userMessageId,
      isCreatedByUser: false,
      sender: 'Assistant',
      text,
    },
  ] as SeedMessage[];

  await seedConversations(getE2EUser().email, [
    { conversationId, title: 'Lazy Math Stability', updatedAt: new Date() },
  ]);
  await seedMessages(getE2EUser().email, conversationId, messages);
  return { conversationId, messageId };
}

test.describe('rich content carousel motion and lazy math stability', () => {
  test('resource carousel renders cards without stagger, keeps nav buttons focus-visible and clickable over iframes, and hides when disabled @scenario:carousel-renders-without-stagger-and-navigates', async ({
    page,
  }) => {
    await setLegacyHtmlPolicy(page, true);
    const { conversationId, messageId } = await seedCarouselConversation(10);

    try {
      await page.goto(`/c/${conversationId}`, { timeout: 20_000 });
      const message = page.locator(`[id="${messageId}"]`);
      const scroller = message.locator('.hide-scrollbar');
      await expect(scroller).toBeVisible({ timeout: 15_000 });

      const metrics = await scroller.evaluate((el) => {
        const root = el.parentElement;
        const cards = Array.from(el.children) as HTMLElement[];
        const gradients = Array.from(
          root?.querySelectorAll(':scope > div[aria-hidden="true"]') ?? [],
        ).map((g) => ({
          transitionProperty: getComputedStyle(g).transitionProperty,
          transitionDuration: getComputedStyle(g).transitionDuration,
        }));
        const runningCardAnims = document.getAnimations().filter((anim) => {
          const target = anim.effect && 'target' in anim.effect ? anim.effect.target : null;
          return target instanceof Element && el.contains(target);
        }).length;
        return {
          cardCount: cards.length,
          maxInlineDelay: Math.max(
            0,
            ...cards.map((c) => Number.parseFloat(c.style.animationDelay || '0')),
          ),
          anyCardTransitionAll: cards.some((c) => c.classList.contains('transition-all')),
          runningCardAnims,
          gradients,
        };
      });

      expect(metrics.cardCount).toBe(10);
      expect(metrics.maxInlineDelay).toBe(0);
      expect(metrics.anyCardTransitionAll).toBe(false);
      expect(metrics.runningCardAnims).toBe(0);
      expect(metrics.gradients).toHaveLength(2);
      for (const gradient of metrics.gradients) {
        expect(gradient.transitionProperty).toBe('opacity');
        expect(Number.parseFloat(gradient.transitionDuration)).toBeLessThanOrEqual(0.2);
      }

      const rightButton = message.getByRole('button', { name: 'Scroll right' });
      await expect(rightButton).toBeVisible();

      /* Keyboard focus without hover must keep the control visible and interactive. */
      await rightButton.focus();
      const focusStyles = await rightButton.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          opacity: Number.parseFloat(cs.opacity),
          pointerEvents: cs.pointerEvents,
          transitionProperty: cs.transitionProperty,
        };
      });
      expect(focusStyles.opacity).toBeGreaterThanOrEqual(0.85);
      expect(focusStyles.pointerEvents).toBe('auto');
      expect(focusStyles.transitionProperty).not.toBe('all');

      /* A direct pointer click on the nav button above sandboxed iframes must scroll immediately. */
      await rightButton.click();
      await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);

      const leftButton = message.getByRole('button', { name: 'Scroll left' });
      await expect(leftButton).toBeVisible();

      /* Reaching the end while the right arrow holds focus must transfer focus cleanly. */
      await rightButton.focus();
      await scroller.evaluate((el) => {
        el.scrollTo({ left: el.scrollWidth - el.clientWidth, behavior: 'instant' });
      });
      await expect(rightButton).toHaveCount(0);
      await expect(leftButton).toBeFocused();
    } finally {
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }

    /* When legacy HTML is disabled by policy, no empty 360px carousel shell may mount. */
    await unroute(page, '**/api/config');
    await setLegacyHtmlPolicy(page, false);
    const disabled = await seedCarouselConversation(4);
    try {
      await page.goto(`/c/${disabled.conversationId}`, { timeout: 20_000 });
      await expect(page.getByText('Carousel footer text.')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(`[id="${disabled.messageId}"] .hide-scrollbar`)).toHaveCount(0);
    } finally {
      await deleteMessagesByConversation([disabled.conversationId]);
      await deleteConversations([disabled.conversationId]);
    }
  });

  test('resource carousel honors reduced motion, RTL scrolling, and ResizeObserver overflow changes @scenario:carousel-honors-reduced-motion-rtl-and-resize', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await setLegacyHtmlPolicy(page, true);
    const rtl = await seedCarouselConversation(8, { rtl: true });

    try {
      await page.goto(`/c/${rtl.conversationId}`, { timeout: 20_000 });
      const message = page.locator(`[id="${rtl.messageId}"]`);
      const scroller = message.locator('.hide-scrollbar');
      await expect(scroller).toBeVisible({ timeout: 15_000 });

      const reduced = await scroller.evaluate((el) => {
        const root = el.parentElement;
        const gradients = Array.from(
          root?.querySelectorAll(':scope > div[aria-hidden="true"]') ?? [],
        ).map((g) => getComputedStyle(g).transitionProperty);
        const btn = root?.querySelector('button');
        return {
          dir: getComputedStyle(el).direction,
          scrollBehavior: getComputedStyle(el).scrollBehavior,
          gradients,
          buttonTransitionProperty: btn ? getComputedStyle(btn).transitionProperty : null,
        };
      });

      expect(reduced.dir).toBe('rtl');
      expect(reduced.scrollBehavior).toBe('auto');
      expect(reduced.gradients).toEqual(['none', 'none']);
      expect(reduced.buttonTransitionProperty).toBe('none');

      /* At RTL start (scrollLeft === 0), Scroll left navigates toward hidden cards; Scroll right is absent. */
      const leftButton = message.getByRole('button', { name: 'Scroll left' });
      const rightButton = message.getByRole('button', { name: 'Scroll right' });
      await expect(leftButton).toBeVisible();
      await expect(rightButton).toHaveCount(0);

      await leftButton.click();
      await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeLessThan(0);
      await expect(rightButton).toBeVisible();
    } finally {
      await deleteMessagesByConversation([rtl.conversationId]);
      await deleteConversations([rtl.conversationId]);
    }

    /* A short 2-card carousel updates arrows when container width changes across overflow threshold. */
    const short = await seedCarouselConversation(2);
    const originalViewport = page.viewportSize();
    try {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(`/c/${short.conversationId}`, { timeout: 20_000 });
      const message = page.locator(`[id="${short.messageId}"]`);
      const scroller = message.locator('.hide-scrollbar');
      await expect(scroller).toBeVisible({ timeout: 15_000 });
      await expect(message.getByRole('button', { name: 'Scroll right' })).toHaveCount(0);

      await page.setViewportSize({ width: 390, height: 844 });
      const shortRightButton = message.getByRole('button', { name: 'Scroll right' });
      await expect(shortRightButton).toBeVisible();

      /* Expanding back until all cards fit transfers focus from the unmounting arrow to the container. */
      await shortRightButton.focus();
      await expect(shortRightButton).toBeFocused();
      await page.setViewportSize({ width: 1280, height: 860 });
      await expect(shortRightButton).toHaveCount(0);
      await expect(scroller).toBeFocused();
    } finally {
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
      await deleteMessagesByConversation([short.conversationId]);
      await deleteConversations([short.conversationId]);
    }
  });

  test('math-only conversation reserves display-math geometry while KaTeX loads and skips highlight chunk @scenario:math-only-reserves-display-box-and-skips-highlight-chunk', async ({
    page,
  }) => {
    const requestedChunks: string[] = [];
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname;
      if (MATH_CHUNK.test(pathname) || HIGHLIGHT_CHUNK.test(pathname)) {
        requestedChunks.push(pathname);
      }
    });

    let releaseKatex: () => void = () => undefined;
    const holdKatex = new Promise<void>((resolve) => {
      releaseKatex = resolve;
    });
    await page.route(MATH_CHUNK, async (route) => {
      await holdKatex;
      await route.continue();
    });

    const { conversationId, messageId } = await seedMathConversation();

    try {
      await page.goto(`/c/${conversationId}`, { timeout: 20_000 });
      const message = page.locator(`[id="${messageId}"]`);
      const anchor = message.getByText('ANCHOR_BELOW_DISPLAY_MATH');
      await expect(anchor).toBeVisible({ timeout: 15_000 });

      const pending = await message.evaluate((root) => {
        const pre = root.querySelector('.markdown pre');
        const p = Array.from(root.querySelectorAll('p')).find((node) =>
          node.textContent?.includes('ANCHOR_BELOW_DISPLAY_MATH'),
        );
        return {
          katexCount: root.querySelectorAll('.katex').length,
          preHeight: pre ? Math.round(pre.getBoundingClientRect().height) : 0,
          preDir: pre ? getComputedStyle(pre).direction : null,
          anchorY: p ? Math.round(p.getBoundingClientRect().y) : null,
        };
      });

      expect(pending.katexCount).toBe(0);
      expect(pending.preHeight).toBeGreaterThanOrEqual(60);
      expect(pending.preDir).toBe('ltr');
      expect(pending.anchorY).not.toBeNull();

      releaseKatex();

      const formulas = message.locator('.katex');
      await expect(formulas).toHaveCount(3, { timeout: 15_000 });
      await expect(message.locator('.katex-display')).toHaveCount(1);
      expect(await formulas.first().evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(
        /KaTeX/,
      );

      const afterAnchorY = await anchor.evaluate((el) => Math.round(el.getBoundingClientRect().y));
      expect(Math.abs(afterAnchorY - (pending.anchorY ?? afterAnchorY))).toBeLessThanOrEqual(25);

      expect(requestedChunks.some((p) => MATH_CHUNK.test(p))).toBe(true);
      expect(requestedChunks.some((p) => HIGHLIGHT_CHUNK.test(p))).toBe(false);
    } finally {
      releaseKatex();
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }
  });

  test('streamed math reply loads KaTeX independently without downloading highlight.js @scenario:streamed-math-reply-loads-katex-independently', async ({
    page,
  }) => {
    const requestedChunks: string[] = [];
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname;
      if (MATH_CHUNK.test(pathname) || HIGHLIGHT_CHUNK.test(pathname)) {
        requestedChunks.push(pathname);
      }
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await sendMessageAndWaitForCompletion(page, 'E2E_MATH_REPLY');

    const formulas = messagesView(page).locator('.katex');
    await expect(formulas).toHaveCount(2);
    await expect(formulas.first()).toBeVisible();
    expect(await formulas.first().evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(
      /KaTeX/,
    );
    expect(requestedChunks.some((p) => MATH_CHUNK.test(p))).toBe(true);
    expect(requestedChunks.some((p) => HIGHLIGHT_CHUNK.test(p))).toBe(false);
  });
});
