import { expect, test } from '../fixtures';
import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  getAccessToken,
  requestJson,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { cleanupAgent, selectAgent, uniqueAgentName } from '../agents.helpers';

/**
 * The sidebar animates its width, and an artifact beside it is a page of its own that lays itself
 * out again for each width it is given. It gets one for a whole slide.
 */
test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });

const TITLE = 'Steady report';
/** Keeps each width that it was laid out with. */
const PAGE = `<!doctype html><h1>Steady</h1><script>
const seen = [];
new ResizeObserver(() => {
  seen.push(innerWidth);
  document.documentElement.dataset.seen = JSON.stringify(seen);
}).observe(document.documentElement);
</script>`;

const outer = (page: Page) => page.locator('iframe[src*="/exhibit/"]');
const inner = (page: Page) => outer(page).contentFrame().frameLocator('iframe').locator('html');
const shell = (page: Page) => page.locator('aside[data-sidebar-shell]');

const seen = async (page: Page): Promise<number[]> =>
  JSON.parse((await inner(page).getAttribute('data-seen')) ?? '[]');

/** The frame, and the room that it has, which cuts off what is too wide. */
const measure = (page: Page) =>
  outer(page).evaluate((frame) => {
    const own = frame.getBoundingClientRect();
    const room = frame.parentElement?.parentElement?.getBoundingClientRect() ?? own;
    return {
      width: own.width,
      room: room.width,
      start: own.left - room.left,
      end: room.right - own.right,
    };
  });

/** Presses the sidebar's button. `slides` waits for the end of its movement, which has to be one. */
async function toggle(page: Page, action: 'open' | 'close', slides = true): Promise<void> {
  const moved = shell(page).evaluate(
    (aside, isMoving) =>
      isMoving
        ? new Promise<void>((resolve) => {
            aside.addEventListener('transitionend', (event) => {
              if (event.target === aside && event.propertyName === 'width') {
                resolve();
              }
            });
          })
        : undefined,
    slides,
  );
  await page.getByTestId(`${action}-sidebar-button`).click();
  await moved;
}

/** Folds or opens the sidebar and answers with the widths that the artifact had since. */
async function widthsOf(page: Page, action: 'open' | 'close', slides = true): Promise<number[]> {
  const before = (await seen(page)).length;
  await toggle(page, action, slides);
  await expect
    .poll(async () => {
      const { width, room } = await measure(page);
      const last = (await seen(page)).at(-1) ?? 0;
      return Math.abs(width - room) < 0.01 && Math.abs(last - room) <= 1;
    })
    .toBe(true);
  /** Panels beside each other share fractions of a pixel, which can round off at the end. */
  const widths = (await seen(page)).slice(before);
  return widths.filter((width, index) => !index || Math.abs(width - widths[index - 1]) > 1);
}

async function expectOneLayout(page: Page): Promise<void> {
  await expect(shell(page)).not.toHaveAttribute('data-sidebar-transition', 'none');
  await expect.poll(async () => (await seen(page)).length).toBeGreaterThan(0);
  const open = (await measure(page)).room;
  expect(await widthsOf(page, 'close')).toHaveLength(1);
  expect((await measure(page)).room).toBeGreaterThan(open);
  expect(await widthsOf(page, 'open')).toHaveLength(1);
  expect((await measure(page)).room).toBeCloseTo(open, 1);
}

/** Holds a slide in its middle, looks, and lets it end. */
async function heldSlide(page: Page) {
  await page.getByTestId('close-sidebar-button').evaluate(async (button: HTMLElement) => {
    const aside = button.closest('aside');
    button.click();
    const width = () =>
      aside
        ?.getAnimations()
        .find((one) => one instanceof CSSTransition && one.transitionProperty === 'width');
    await new Promise<void>((resolve) => {
      const look = () => (width() ? resolve() : requestAnimationFrame(look));
      look();
    });
    const slide = width();
    slide?.pause();
    if (slide) {
      slide.currentTime = 60;
    }
  });
  const held = await measure(page);
  await shell(page).evaluate((aside) => aside.getAnimations().forEach((one) => one.finish()));
  return held;
}

test('an artifact is laid out once each time the sidebar folds or opens @scenario:artifact-steady-width-while-sidebar-slides', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.addInitScript(() => {
    localStorage.setItem('unifiedSidebarExpanded', 'true');
    localStorage.removeItem('side:width');
  });
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('Steady author'),
      tools: ['artifact_tools'],
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  try {
    await selectAgent(page, agent.name ?? '');
    const args = { title: TITLE, kind: 'html', files: [{ path: 'index.html', content: PAGE }] };
    await sendMessageAndWaitForCompletion(
      page,
      `E2E_ARTIFACT_CALL:${JSON.stringify({ name: 'create_artifact', args })}`,
    );
    await test.step('docked beside its chat', () => expectOneLayout(page));

    const { data } = await requestJson<{ data: { artifactId: string; title: string }[] }>(page, {
      path: '/api/artifacts',
      token,
    });
    const address = `/a/${data.find((one) => one.title === TITLE)?.artifactId}`;
    await test.step('on its own page', async () => {
      await page.goto(address);
      await expectOneLayout(page);
      const held = await heldSlide(page);
      expect(held.width).toBeGreaterThan(held.room + 1);
      expect(held.start).toBeCloseTo(0, 1);
    });

    await test.step('from right to left', async () => {
      await page.evaluate(() => localStorage.setItem('lang', JSON.stringify('ar-EG')));
      await page.goto(address);
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expectOneLayout(page);
      const held = await heldSlide(page);
      expect(held.width).toBeGreaterThan(held.room + 1);
      expect(held.end).toBeCloseTo(0, 1);
    });

    await test.step('with reduced motion', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(address);
      await expect.poll(async () => (await seen(page)).length).toBeGreaterThan(0);
      expect(await widthsOf(page, 'close', false)).toHaveLength(1);
      expect(await widthsOf(page, 'open', false)).toHaveLength(1);
    });
  } finally {
    await cleanupAgent(page, agent.id);
  }
});
