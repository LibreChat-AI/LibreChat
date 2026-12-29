import type { Page } from '@playwright/test';
import type { Mode } from './deployment-theme.helpers';
import { cleanupAgent, createAgent, selectAgent, uniqueAgentName } from '../agents.helpers';
import { getAccessToken, NEW_CHAT_PATH, sendMessageAndWaitForCompletion } from '../helpers';
import { CACHE_KEY, inlineTheme, openChat, serveTheme } from './deployment-theme.helpers';
import { expect, test } from '../fixtures';

/**
 * What a reload of a chat shows between the first paint and the finished chat. Every frame is
 * sampled in a `requestAnimationFrame` callback, which runs before the frame paints.
 */
test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

/** What the message box says when no agent is selected, or when the selected one is gone. */
const SELECT_AGENT = /Please select an agent|Select another agent/;

type Sample = { background: string; hint: string | null };

declare global {
  interface Window {
    __reloadSamples?: Sample[];
  }
}

/** Records each distinct look of the page: the colour behind the messages, and the hint in the
 *  message box (null while there is no box). */
async function sampleReload(page: Page) {
  await page.addInitScript(() => {
    const samples: Sample[] = [];
    window.__reloadSamples = samples;
    const backgroundAt = (x: number, y: number) => {
      const painted = [...document.elementsFromPoint(x, y), document.documentElement]
        .map((element) => getComputedStyle(element).backgroundColor)
        .find((color) => color !== 'rgba(0, 0, 0, 0)');
      return painted ?? 'none';
    };
    const sample = () => {
      if (document.body) {
        const next = {
          /* Above the message box and right of the sidebar, where only the chat is. */
          background: backgroundAt(window.innerWidth - 40, window.innerHeight * 0.2),
          hint:
            document
              .querySelector<HTMLTextAreaElement>('#prompt-textarea')
              ?.getAttribute('placeholder') ?? null,
        };
        const last = samples[samples.length - 1];
        if (last?.background !== next.background || last.hint !== next.hint) {
          samples.push(next);
        }
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

const samples = (page: Page) => page.evaluate(() => window.__reloadSamples ?? []);

const backgrounds = async (page: Page) => [
  ...new Set((await samples(page)).map(({ background }) => background)),
];

async function reloadChat(page: Page) {
  await page.reload();
  await expect(page.getByTestId('composer-surface')).toBeVisible({ timeout: 60_000 });
  /* The finished chat, a few frames on. */
  await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveAttribute(
    'placeholder',
    /\S/,
  );
  /* The colour of the page is only for the load: the next page may be drawn on another one. */
  await expect(page.locator('html')).not.toHaveAttribute('data-chat-boot');
}

const canvases: Record<Mode, { standard: string; themed: string }> = {
  light: { standard: 'rgb(247, 247, 248)', themed: 'rgb(252, 244, 232)' },
  dark: { standard: 'rgb(23, 23, 23)', themed: 'rgb(16, 22, 34)' },
};

for (const mode of ['light', 'dark'] as const) {
  test.describe(`the background of a reload (${mode})`, () => {
    test.use({ colorScheme: mode });

    test(`stays the colour of the chat in the standard theme @scenario:chat-reload-one-background-${mode}`, async ({
      page,
    }) => {
      await serveTheme(
        page,
        () => null,
        () => false,
      );
      await openChat(page);
      await sampleReload(page);
      await reloadChat(page);
      expect(await backgrounds(page)).toEqual([canvases[mode].standard]);
    });

    test(`stays the colour of the chat in a deployment theme @scenario:chat-reload-one-themed-background-${mode}`, async ({
      page,
    }) => {
      await serveTheme(
        page,
        () => inlineTheme,
        () => false,
      );
      await openChat(page);
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), CACHE_KEY))
        .not.toBeNull();
      await sampleReload(page);
      await reloadChat(page);
      expect(await backgrounds(page)).toEqual([canvases[mode].themed]);
    });
  });
}

test.describe('the message box of a reload', () => {
  test.setTimeout(90_000);
  let agent: { id: string; name: string };

  test.beforeEach(async ({ page }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    const name = uniqueAgentName('E2E Reload Agent');
    const { id } = await createAgent(page, await getAccessToken(page), name);
    agent = { id, name };
    await page.reload();
    await selectAgent(page, name);
    await sendMessageAndWaitForCompletion(page, 'Keep this chat');
    await sampleReload(page);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await cleanupAgent(page, agent?.id);
  });

  const isAgentRead = (url: URL) =>
    url.pathname === '/api/agents' || url.pathname === `/api/agents/${agent.id}`;

  test('does not ask for an agent while the one of the chat loads @scenario:chat-reload-keeps-agent-hint', async ({
    page,
  }) => {
    await page.route(isAgentRead, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await route.continue();
    });
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveAttribute(
      'placeholder',
      `Message ${agent.name}`,
      { timeout: 30_000 },
    );
    expect((await samples(page)).filter(({ hint }) => SELECT_AGENT.test(hint ?? ''))).toEqual([]);
  });

  test('has a hint when the agent of the chat fails to load @scenario:chat-reload-agent-fails', async ({
    page,
  }) => {
    await page.route(isAgentRead, (route) => route.fulfill({ status: 500, json: {} }));
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveAttribute(
      'placeholder',
      'Message Agent',
      { timeout: 30_000 },
    );
    await expect(page.getByText('Unavailable agent')).toHaveCount(0);
    expect((await samples(page)).filter(({ hint }) => SELECT_AGENT.test(hint ?? ''))).toEqual([]);
  });
});
