import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, getAccessToken, requestJson } from '../helpers';
import { cleanupAgent } from '../agents.helpers';
import { expect, test, unroute } from '../fixtures';

/**
 * The welcome greeting picks its size from its length alone, so where it wraps
 * depends on the name in it. On a narrow phone that used to leave the last word
 * alone on its own line ("Good morning, Daniel / Xavier"); the greeting now
 * balances its lines instead, and a greeting that fits keeps its single line.
 */

const NBSP = String.fromCharCode(0xa0);

/** Answers the startup config with a fixed greeting, so the text does not follow the clock. */
async function serveGreeting(page: Page, greeting: () => string) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        interface: { ...config.interface, landingHeading: 'greeting', customWelcome: greeting() },
      },
    });
  });
}

/** The greeting's lines, as the words each one holds, read from the word boxes' layout. */
async function greetingLines(page: Page, greeting: string) {
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const heading = page.locator('main .split-parent');
  await expect(heading).toContainText(greeting, { timeout: 30000 });
  return heading.evaluate((node, nbsp) => {
    const lines = new Map<number, string[]>();
    for (const word of Array.from(
      node.querySelectorAll<HTMLElement>(':scope > span[aria-hidden]'),
    )) {
      const text = (word.textContent ?? '').split(nbsp).join(' ').trim();
      lines.set(word.offsetTop, [...(lines.get(word.offsetTop) ?? []), text]);
    }
    return [...lines.entries()].sort(([a], [b]) => a - b).map(([, line]) => line);
  }, NBSP);
}

/** Greetings that left a word alone at these widths before the lines were balanced. */
const NARROW_CASES = [
  { width: 320, greeting: 'Good morning, Daniel Xavier' },
  { width: 320, greeting: "How's the day going, Test User?" },
  { width: 340, greeting: "How's the day going, Daniel Xavier?" },
];

test('a wrapped greeting leaves no word alone on its last line on a narrow phone @scenario:wrapped-greeting-has-no-orphan-on-a-narrow-phone', async ({
  page,
}) => {
  test.setTimeout(90000);
  let current = NARROW_CASES[0].greeting;
  await serveGreeting(page, () => current);
  for (const { width, greeting } of NARROW_CASES) {
    current = greeting;
    await page.setViewportSize({ width, height: 700 });
    const lines = await greetingLines(page, greeting);
    const label = `${greeting} at ${width}px: ${JSON.stringify(lines)}`;
    expect(lines.length, label).toBeGreaterThan(1);
    expect(lines.at(-1)!.length, label).toBeGreaterThan(1);
  }
});

test('a greeting that fits keeps a single line on a wide screen @scenario:fitting-greeting-stays-on-one-line', async ({
  page,
}) => {
  const greeting = "How's the day going, Daniel Xavier?";
  await serveGreeting(page, () => greeting);
  await page.setViewportSize({ width: 1280, height: 800 });
  expect(await greetingLines(page, greeting)).toHaveLength(1);
});

test('long greetings, agent names, descriptions, and unbroken URLs stay inside 320px and 390px viewports @scenario:landing-greeting-wraps-without-overflow-on-narrow-phones', async ({
  page,
}) => {
  test.setTimeout(90000);
  const urlGreeting =
    'Check https://status.example.com/deployments/2026/release-candidate-overview today';
  const agentName = 'EnterpriseKnowledgeBaseAndWorkflowOrchestrator';
  const agentDescription =
    'Read runbooks at https://docs.example.com/platform/guides/getting-started-with-workflows-and-automation';
  let agentId: string | undefined;

  try {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const token = await getAccessToken(page);
    const created = await requestJson<AgentDetail>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: agentName,
        description: agentDescription,
        instructions: 'Keep this fixture deterministic.',
        provider: MOCK_ENDPOINTS[0].label,
        model: MOCK_ENDPOINTS[0].model,
      },
    });
    agentId = created.id;

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });

      await unroute(page, '**/api/config');
      await serveGreeting(page, () => urlGreeting);
      await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
      const heading = page.locator('main .split-parent');
      await expect(heading).toContainText(urlGreeting, { timeout: 30000 });

      const greetingMetrics = await page.evaluate(() => {
        const main = document.querySelector('main')!;
        const headingEl = main.querySelector<HTMLElement>('.split-parent')!;
        const rect = headingEl.getBoundingClientRect();
        const splitNormalWords = Array.from(
          headingEl.querySelectorAll<HTMLElement>(':scope > span[aria-hidden]'),
        )
          .filter((word) => word.textContent === 'Check' || word.textContent === 'today')
          .filter((word) => {
            const tops = new Set(
              Array.from(word.querySelectorAll<HTMLElement>('span')).map((l) => l.offsetTop),
            );
            return tops.size > 1;
          })
          .map((word) => word.textContent);
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          mainOverflow: main.scrollWidth - main.clientWidth,
          left: rect.left,
          right: rect.right,
          splitNormalWords,
        };
      });

      expect(
        greetingMetrics.docOverflow,
        `greeting doc overflow at ${width}px`,
      ).toBeLessThanOrEqual(0);
      expect(
        greetingMetrics.mainOverflow,
        `greeting main overflow at ${width}px`,
      ).toBeLessThanOrEqual(0);
      expect(greetingMetrics.left, `greeting left at ${width}px`).toBeGreaterThanOrEqual(-1);
      expect(greetingMetrics.right, `greeting right at ${width}px`).toBeLessThanOrEqual(width + 1);
      expect(greetingMetrics.splitNormalWords, `normal words at ${width}px`).toEqual([]);

      await unroute(page, '**/api/config');
      await page.goto(`${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(agentId)}`, {
        timeout: 15000,
      });
      await expect(page.locator('main .split-parent')).toContainText(agentName, { timeout: 30000 });
      await expect(page.locator('main').getByText(agentDescription)).toBeVisible({
        timeout: 30000,
      });

      const agentMetrics = await page.evaluate((descText) => {
        const main = document.querySelector('main')!;
        const headingEl = main.querySelector<HTMLElement>('.split-parent')!;
        const hRect = headingEl.getBoundingClientRect();
        const descEl = Array.from(main.querySelectorAll<HTMLElement>('div, p')).find(
          (el) => el.textContent?.trim() === descText,
        )!;
        const dRect = descEl.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          mainOverflow: main.scrollWidth - main.clientWidth,
          headingLeft: hRect.left,
          headingRight: hRect.right,
          descLeft: dRect.left,
          descRight: dRect.right,
        };
      }, agentDescription);

      expect(agentMetrics.docOverflow, `agent doc overflow at ${width}px`).toBeLessThanOrEqual(0);
      expect(agentMetrics.mainOverflow, `agent main overflow at ${width}px`).toBeLessThanOrEqual(0);
      expect(agentMetrics.headingLeft, `agent heading left at ${width}px`).toBeGreaterThanOrEqual(
        -1,
      );
      expect(agentMetrics.headingRight, `agent heading right at ${width}px`).toBeLessThanOrEqual(
        width + 1,
      );
      expect(agentMetrics.descLeft, `agent desc left at ${width}px`).toBeGreaterThanOrEqual(-1);
      expect(agentMetrics.descRight, `agent desc right at ${width}px`).toBeLessThanOrEqual(
        width + 1,
      );
    }
  } finally {
    await cleanupAgent(page, agentId);
  }
});
