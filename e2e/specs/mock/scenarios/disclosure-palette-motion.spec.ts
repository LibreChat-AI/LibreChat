import { expect, test } from '@playwright/test';
import type { Locator, Page, Route } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, messagesView, selectMockEndpoint } from '../helpers';

/**
 * Browser regressions for composer palette and chat disclosure motion:
 * - Virtualized palette grid does not layout-animate height, departing upload rows use ease-out,
 *   interrupting a collapse mid-flight keeps secondary upload options expanded, and reduced motion
 *   collapses immediately.
 * - The panels of a message (Summary, Thoughts, tool groups) glide open and shut through the
 *   heights in between, the first time as well, all with one duration and curve, and a closed one
 *   is `inert` and drops its body, with motion reduced too.
 * - `AutoHeight` transitions only `height` (never `all`) and skips inline height pinning under
 *   `prefers-reduced-motion: reduce`.
 */
test.describe.configure({ timeout: 120_000 });

type Part = Record<string, unknown>;

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const DONE = 'Disclosure motion fixture done.';
const unique = (prefix: string) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function openFixtureConversation(page: Page, content: Part[], attachments: Part[] = []) {
  const conversationId = unique('e2e-disclosure-motion');
  const now = new Date(0).toISOString();
  const messageId = `${conversationId}-msg`;
  const message = {
    messageId,
    conversationId,
    parentMessageId: NO_PARENT,
    isCreatedByUser: false,
    sender: 'Assistant',
    endpoint: 'Mock Provider A',
    model: 'mock-model-a',
    text: '',
    content: [...content, { type: 'text', text: DONE }],
    attachments: attachments.map((attachment) => ({ ...attachment, messageId })),
    createdAt: now,
    updatedAt: now,
  };
  const conversation = {
    conversationId,
    title: 'Disclosure motion',
    endpoint: 'Mock Provider A',
    endpointType: 'custom',
    model: 'mock-model-a',
    createdAt: now,
    updatedAt: now,
  };
  const convoIdRe = escapeRe(conversationId);
  await page.route(new RegExp(`/api/convos/${convoIdRe}(?:\\?.*)?$`), (route: Route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(conversation),
    }),
  );
  await page.route(new RegExp(`/api/messages/${convoIdRe}(?:\\?.*)?$`), (route: Route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([message]),
    }),
  );
  await page.goto(`/c/${conversationId}`, { timeout: 30_000 });
  await expect(messagesView(page).getByText(DONE)).toBeVisible({ timeout: 20_000 });
}

test.describe('composer palette and chat disclosure motion', () => {
  test('palette avoids virtualized height transitions, survives mid-collapse reopen, and collapses immediately under reduced motion @scenario:palette-resize-reopen-and-reduced-motion', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const paletteBtn = page.getByTestId('composer-palette-button');
    const dialog = page.getByRole('dialog', { name: 'Attach and tools' });
    await expect(paletteBtn).toBeVisible();
    await paletteBtn.click();
    await expect(dialog).toBeVisible();

    const gridCheck = await dialog.evaluate((root) => {
      const grid = root.querySelector('.ReactVirtualized__Grid');
      const style = grid ? getComputedStyle(grid) : null;
      return {
        hasLegacyRowsClass: root.querySelector('.composer-palette-rows') !== null,
        gridTransitionProperty: style?.transitionProperty ?? null,
        gridTransitionDuration: style?.transitionDuration ?? null,
      };
    });
    expect(gridCheck.hasLegacyRowsClass).toBe(false);
    if (gridCheck.gridTransitionProperty != null) {
      expect(gridCheck.gridTransitionProperty).not.toContain('height');
    }

    const moreRow = dialog.locator('[data-row-key="attach:more"]');
    if ((await moreRow.count()) > 0) {
      await moreRow.click();
      await expect
        .poll(() => dialog.locator('[data-row-key^="local:"]').count())
        .toBeGreaterThan(1);

      // Interrupt collapse within the 110ms fade-out window and verify ease-out timing
      const interrupt = await dialog.evaluate(
        (root) =>
          new Promise<{
            rowOutTiming: string | null;
            attachCountAfter: number;
          }>((resolve) => {
            const btn = root.querySelector<HTMLElement>('[data-row-key="attach:more"]');
            if (!btn) {
              resolve({ rowOutTiming: null, attachCountAfter: 0 });
              return;
            }
            btn.click();
            window.setTimeout(() => {
              const departing = root.querySelector('.animate-composer-palette-row-out');
              const rowOutTiming = departing
                ? getComputedStyle(departing).animationTimingFunction
                : null;
              btn.click();
              window.setTimeout(() => {
                resolve({
                  rowOutTiming,
                  attachCountAfter: root.querySelectorAll('[data-row-key^="local:"]').length,
                });
              }, 220);
            }, 30);
          }),
      );
      if (interrupt.rowOutTiming != null) {
        expect(interrupt.rowOutTiming).not.toBe('cubic-bezier(0.4, 0, 1, 1)');
      }
      expect(interrupt.attachCountAfter).toBeGreaterThan(1);

      // Under reduced motion, collapse happens immediately without waiting for ROW_FADE_MS
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect
        .poll(() =>
          page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches),
        )
        .toBe(true);
      await page.waitForTimeout(50);
      const immediateCount = await dialog.evaluate(
        (root) =>
          new Promise<number>((resolve) => {
            const btn = root.querySelector<HTMLElement>('[data-row-key="attach:more"]');
            if (!btn) {
              resolve(0);
              return;
            }
            btn.click();
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve(root.querySelectorAll('[data-row-key^="local:"]').length);
              });
            });
          }),
      );
      expect(immediateCount).toBe(1);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }

    const closeBtn = dialog.getByRole('button', { name: 'Close', exact: true });
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await expect(dialog).toBeHidden();
  });

  test('the panels of a message glide open and shut alike, and drop their text once closed @scenario:chat-disclosures-reduced-layout-and-unmount', async ({
    page,
  }) => {
    const thoughtMarker = unique('disclosure-thought-marker');
    const summaryMarker = unique('disclosure-summary-marker');
    const long = (marker: string) => `${marker}\n\n${'One more line of text.\n\n'.repeat(12)}`;

    await page.addInitScript(() => {
      window.localStorage.setItem('showThinking', 'false');
    });
    await openFixtureConversation(page, [
      { type: 'summary', content: [{ type: 'text', text: long(summaryMarker) }], tokenCount: 42 },
      { type: 'think', think: long(thoughtMarker) },
      {
        type: 'tool_call',
        tool_call: {
          id: 'tc-motion-1',
          name: 'bash_tool',
          args: JSON.stringify({ command: 'echo ok', intent: 'Check motion' }),
          output: 'ok',
          progress: 1,
          type: 'tool_call',
          runStepStatus: 'completed',
        },
      },
    ]);
    const view = messagesView(page);

    /** Presses the toggle and counts the heights its panel is drawn at on the way: none if it jumps,
     *  and otherwise as many as the machine draws frames. */
    const heightsBetween = async (toggle: Locator, panel: Locator) => {
      await toggle.scrollIntoViewIfNeeded();
      await panel.evaluate((element) => {
        const heights: number[] = [];
        Object.assign(window, { panelHeights: heights });
        const until = performance.now() + 700;
        const sample = () => {
          heights.push(Math.round(element.getBoundingClientRect().height));
          if (performance.now() < until) {
            requestAnimationFrame(sample);
          }
        };
        requestAnimationFrame(sample);
      });
      await toggle.click();
      await page.waitForTimeout(750);
      return page.evaluate(() => {
        const heights = (window as unknown as { panelHeights: number[] }).panelHeights;
        const ends = [heights[0], heights[heights.length - 1]];
        return new Set(heights.filter((h) => h > Math.min(...ends) && h < Math.max(...ends))).size;
      });
    };
    const motion = (panel: Locator) =>
      panel.evaluate((element) => {
        const { transitionProperty, transitionDuration, transitionTimingFunction } =
          getComputedStyle(element);
        return { transitionProperty, transitionDuration, transitionTimingFunction };
      });

    const groupToggle = view.getByRole('button', { name: /Ran Code, Thoughts/ }).first();
    const groupMotion = await motion(view.getByTestId('tool-call-group-panel').first());
    expect(groupMotion.transitionProperty).toBe('grid-template-rows, opacity');

    const summaryToggle = view.getByRole('button', { name: 'Conversation summarized' }).first();
    const summaryRegionId = await summaryToggle.getAttribute('aria-controls');
    const summaryRegion = page.locator(`[id="${summaryRegionId}"]`);
    expect(await motion(summaryRegion)).toEqual(groupMotion);
    await expect(summaryRegion).toHaveAttribute('inert', '');
    expect(await heightsBetween(summaryToggle, summaryRegion)).toBeGreaterThan(0);
    await expect(view.getByText(summaryMarker)).toBeVisible();
    await expect(summaryRegion).not.toHaveAttribute('inert', '');
    expect(await heightsBetween(summaryToggle, summaryRegion)).toBeGreaterThan(0);
    await expect(summaryRegion).toHaveAttribute('inert', '');

    await groupToggle.click();
    const thoughtsToggle = view.getByRole('button', { name: 'Thoughts', exact: true }).first();
    await expect(thoughtsToggle).toBeVisible();
    const thoughtsId = await thoughtsToggle.getAttribute('aria-controls');
    const thoughts = page.locator(`[id="${thoughtsId}"]`);
    expect(await motion(thoughts)).toEqual(groupMotion);
    for (let round = 0; round < 2; round++) {
      expect(await heightsBetween(thoughtsToggle, thoughts)).toBeGreaterThan(0);
      await expect(view.getByText(thoughtMarker)).toBeVisible();
      expect(await heightsBetween(thoughtsToggle, thoughts)).toBeGreaterThan(0);
      await expect(view.getByText(thoughtMarker)).toHaveCount(0);
    }

    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await heightsBetween(thoughtsToggle, thoughts)).toBe(0);
    await expect(view.getByText(thoughtMarker)).toBeVisible();
    expect(await heightsBetween(thoughtsToggle, thoughts)).toBe(0);
    await expect(view.getByText(thoughtMarker)).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });

  test('AutoHeight transitions only height and skips inline height pinning under reduced motion @scenario:autoheight-and-collapse-explicit-transitions', async ({
    page,
  }) => {
    await openFixtureConversation(page, [
      {
        type: 'ask_user_question',
        ask_user_question: {
          actionId: 'ask-motion-1',
          questions: [
            {
              id: 'q1',
              header: 'Step 1',
              question: 'Short step?',
              options: [
                { label: 'One', value: '1' },
                { label: 'Two', value: '2' },
              ],
            },
            {
              id: 'q2',
              header: 'Step 2',
              question: 'Expanded step with additional choices?',
              description: 'Extra description text to produce a measurable height delta.',
              options: [
                { label: 'Choice A', value: 'a' },
                { label: 'Choice B', value: 'b' },
                { label: 'Choice C', value: 'c' },
                { label: 'Choice D', value: 'd' },
              ],
            },
          ],
        },
      },
    ]);

    const view = messagesView(page);
    const nav = view.getByRole('group', { name: 'Question navigation' });
    await expect(nav).toBeVisible();

    const beforeStep = await nav.evaluate((el) => {
      const clip = el.closest('.-m-1') as HTMLElement | null;
      if (!clip) return null;
      const s = getComputedStyle(clip);
      return {
        transitionProperty: s.transitionProperty,
        inlineHeight: clip.style.height,
        rectHeight: Math.round(clip.getBoundingClientRect().height),
      };
    });
    expect(beforeStep).not.toBeNull();
    expect(beforeStep?.transitionProperty).toBe('height');
    expect(beforeStep?.inlineHeight).toMatch(/px$/);

    await view.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(view.getByText('Expanded step with additional choices?')).toBeVisible();

    await expect
      .poll(async () =>
        nav.evaluate((el) => {
          const clip = el.closest('.-m-1') as HTMLElement | null;
          return clip ? Math.round(clip.getBoundingClientRect().height) : 0;
        }),
      )
      .toBeGreaterThan(beforeStep?.rectHeight ?? 0);

    // Reduced motion releases inline height pinning and disables transition
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(async () =>
        nav.evaluate((el) => {
          const clip = el.closest('.-m-1') as HTMLElement | null;
          return clip
            ? {
                inlineHeight: clip.style.height,
                transition: getComputedStyle(clip).transitionProperty,
              }
            : null;
        }),
      )
      .toEqual({ inlineHeight: '', transition: 'none' });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });
});
