import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { openSettings } from './ui-scale.helpers';
import { closeContext, expect, test } from '../fixtures';
import { NEW_CHAT_PATH, modelSelectorTrigger } from '../helpers';
import { openPanel } from './panels';

const LONG_SKILL_NAME = 'benachrichtigungseinstellungen-enterprise-compliance-onboarding-v12';
const SHORT_SKILL_NAME = 'short-skill';
const LONG_SKILL_FILE = 'compliance-audit-checklist-2026-quarterly-verification-guide.md';
const SHORT_SKILL_FILE = 'README.md';

const LONG_MODEL_ID = 'gpt-5-enterprise-ultra-long-model-identifier-2026-12-01-preview';
const SHORT_MODEL_ID = 'mock-model-a';

const LONG_LATIN_TITLE =
  'Benachrichtigungseinstellungen — Senior Product Design Engineer Platform Infrastructure Architecture';
const ARABIC_TITLE =
  'نور الهدى عبد الرحمن — مساعد تحليل البيانات المالية للمؤسسات والتقارير الربعية المتكاملة';
const SHORT_AGENT_TITLE = 'Sam Lee';
const SHORT_MEMORY_KEY = 'short_key';

const LONG_FILE_PDF = 'Q3 Board Deck — FINAL (revised) v12 [approved by legal].pdf';
const MIXED_FILE_CSV = 'Benachrichtigungseinstellungen_Đặng Thị Ngọc Hân_نور الهدى عبد الرحمن.csv';
const PATHOLOGICAL_EXT_FILE =
  'quarterly-budget-summary.superlongpathologicalextensionname1234567890abcdef';
const DOTFILE_NAME = '.gitignore';
const NO_EXT_FILE = 'Makefile';
const SHORT_JSON_FILE = 'a.json';
const SHORT_XLSX_FILE = 'x.xlsx';
const ARABIC_FILE_PDF = 'تقرير_الربع_الثالث_المعتمد_نهائي_للمراجعة_النهائية.pdf';

/**
 * Pins `document.documentElement.dir` the way an RTL/LTR UI locale would. The app's language sync
 * stamps `dir` from the active language whenever it runs, so the observer re-applies the target.
 */
async function setDirection(page: Page, dir: 'ltr' | 'rtl'): Promise<void> {
  await page.evaluate((value) => {
    const root = document.documentElement;
    const state = window as unknown as { __e2eDirPin?: MutationObserver };
    state.__e2eDirPin?.disconnect();
    root.dir = value;
    const pin = new MutationObserver(() => {
      if (root.dir !== value) {
        root.dir = value;
      }
    });
    pin.observe(root, { attributes: true, attributeFilter: ['dir'] });
    state.__e2eDirPin = pin;
  }, dir);
  await expect(page.locator('html')).toHaveAttribute('dir', dir);
}

/**
 * Moves the pointer onto `locator` with real motion across two points so TooltipAnchor's
 * document-level `mouseMoving` guard registers pointer movement even on the first hover of a page.
 */
async function hoverAnchor(page: Page, locator: Locator): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  // Let any layout resize or scrollIntoViewIfNeeded scroll event flush before moving the pointer,
  // because TooltipAnchor resets its `mouseMoving` guard on document `scroll`.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error('Expected tooltip anchor to have a layout box');
  }
  const cx = box.x + Math.min(box.width / 2, 40);
  const cy = box.y + box.height / 2;
  // Enter cleanly from outside the target's top/leading edge so `mouseenter` always fires.
  await page.mouse.move(Math.max(1, box.x - 4), Math.max(1, box.y - 4));
  await page.mouse.move(cx, cy, { steps: 3 });
  await page.mouse.move(cx + 3, cy, { steps: 2 });
}

async function movePointerAway(page: Page): Promise<void> {
  await page.mouse.move(1, 1);
}

test.describe('RTL controls, overflow tooltips, file chips, and auto-refill formatting', () => {
  test('PasskeySignIn uses logical spacing and SkillListItem flips collapsed chevron and gates tooltips in RTL @scenario:rtl-skills-and-passkey-controls', async ({
    browser,
    page,
  }) => {
    test.setTimeout(90_000);

    // 1. PasskeySignIn on /login in RTL (fresh unauthenticated context).
    const unauthContext = await browser.newContext({
      storageState: undefined,
      viewport: page.viewportSize() ?? { width: 1280, height: 800 },
    });
    try {
      const loginPage = await unauthContext.newPage();
      await loginPage.route('**/api/config', async (route) => {
        const response = await route.fetch();
        const config = await response.json();
        await route.fulfill({
          response,
          json: { ...config, passkeyLoginEnabled: true },
        });
      });
      await loginPage.goto('/login', { timeout: 20_000 });
      await setDirection(loginPage, 'rtl');

      const passkey = loginPage.getByTestId('passkey');
      await expect(passkey).toBeVisible({ timeout: 20_000 });
      const geometry = await passkey.evaluate((button) => {
        const icon = button.firstElementChild as HTMLElement;
        const label = button.lastElementChild as HTMLElement;
        const iconRect = icon.getBoundingClientRect();
        const labelRect = label.getBoundingClientRect();
        const style = getComputedStyle(button);
        return {
          gap: parseFloat(style.columnGap || style.gap || '0'),
          iconLeft: iconRect.left,
          labelRight: labelRect.right,
          labelAlign: getComputedStyle(label).textAlign,
        };
      });
      expect(geometry.gap).toBeGreaterThanOrEqual(10);
      expect(geometry.iconLeft - geometry.labelRight).toBeGreaterThanOrEqual(8);
      expect(['start', 'right']).toContain(geometry.labelAlign);
    } finally {
      await closeContext(unauthContext);
    }

    // 2. SkillListItem chevron rotation, dir=auto, overflow-only tooltip, reduced motion & a11y.
    await page.addInitScript(() => {
      window.localStorage.setItem('sidebarPresentation', JSON.stringify('sidebar'));
    });
    await page.route('**/api/skills**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/skills') {
        await route.fulfill({
          json: {
            skills: [
              {
                _id: 'e2e-rtl-skill-1',
                name: LONG_SKILL_NAME,
                description: 'Compliance onboarding workflow',
                fileCount: 2,
                alwaysApply: true,
                createdAt: '2026-07-01T00:00:00.000Z',
                updatedAt: '2026-07-01T00:00:00.000Z',
              },
              {
                _id: 'e2e-rtl-skill-2',
                name: SHORT_SKILL_NAME,
                description: 'Short skill',
                fileCount: 0,
                alwaysApply: false,
                createdAt: '2026-07-01T00:00:00.000Z',
                updatedAt: '2026-07-01T00:00:00.000Z',
              },
            ],
            has_more: false,
          },
        });
        return;
      }
      if (pathname === '/api/skills/e2e-rtl-skill-1/files') {
        await route.fulfill({
          json: {
            files: [
              {
                _id: 'sf-1',
                skillId: 'e2e-rtl-skill-1',
                relativePath: `guides/${LONG_SKILL_FILE}`,
                file_id: 'f-sf-1',
                filename: LONG_SKILL_FILE,
                filepath: `/uploads/guides/${LONG_SKILL_FILE}`,
                source: 'local',
                mimeType: 'text/markdown',
                bytes: 1200,
                category: 'reference',
                isExecutable: false,
                author: 'u-1',
                createdAt: '2026-07-01T00:00:00.000Z',
                updatedAt: '2026-07-01T00:00:00.000Z',
              },
              {
                _id: 'sf-2',
                skillId: 'e2e-rtl-skill-1',
                relativePath: SHORT_SKILL_FILE,
                file_id: 'f-sf-2',
                filename: SHORT_SKILL_FILE,
                filepath: `/uploads/${SHORT_SKILL_FILE}`,
                source: 'local',
                mimeType: 'text/markdown',
                bytes: 120,
                category: 'reference',
                isExecutable: false,
                author: 'u-1',
                createdAt: '2026-07-01T00:00:00.000Z',
                updatedAt: '2026-07-01T00:00:00.000Z',
              },
            ],
          },
        });
        return;
      }
      await route.continue();
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 20_000 });
    await openPanel(page, 'skills', 'Skills');
    await setDirection(page, 'rtl');

    const longSkillBtn = page.getByRole('button', { name: new RegExp(LONG_SKILL_NAME) }).first();
    const shortSkillBtn = page.getByRole('button', { name: SHORT_SKILL_NAME, exact: true }).first();
    await expect(longSkillBtn).toBeVisible({ timeout: 20_000 });
    await expect(shortSkillBtn).toBeVisible();

    // Collapsed chevron rotates +90deg in RTL (and -90deg in LTR) via Tailwind v4 `rotate`.
    const toggleBtn = page.getByRole('button', { name: `Toggle files for ${LONG_SKILL_NAME}` });
    await expect(toggleBtn).toBeVisible();
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    const chevronSvg = toggleBtn.locator('svg');
    await expect(chevronSvg).toHaveAttribute('aria-hidden', 'true');
    await expect(chevronSvg).toHaveCSS('rotate', '90deg');

    await setDirection(page, 'ltr');
    await expect(chevronSvg).toHaveCSS('rotate', '-90deg');
    await setDirection(page, 'rtl');
    await expect(chevronSvg).toHaveCSS('rotate', '90deg');

    // Long skill name has dir="auto", overflows, and shows tooltip on hover; short skill does not.
    const longSpan = longSkillBtn.locator('span[dir="auto"]').first();
    await expect(longSpan).toHaveCSS('direction', 'ltr');
    const longOverflows = await longSpan.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(longOverflows).toBe(true);

    await hoverAnchor(page, longSkillBtn);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_SKILL_NAME);

    await movePointerAway(page);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, shortSkillBtn);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    // Reduced motion disables chevron transition duration.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(toggleBtn.locator('svg')).toHaveCSS('transition-property', 'none');
    await page.emulateMedia({ reducedMotion: null });

    // Expanding shows file tree with dir="auto" and overflow-gated tooltips.
    await toggleBtn.click();
    const guidesBtn = page.getByRole('button', { name: 'guides', exact: true });
    await expect(guidesBtn).toBeVisible({ timeout: 10_000 });
    await guidesBtn.click();

    const longFileBtn = page.getByRole('button', { name: LONG_SKILL_FILE, exact: true });
    const shortFileBtn = page.getByRole('button', { name: SHORT_SKILL_FILE, exact: true });
    await expect(longFileBtn).toBeVisible({ timeout: 10_000 });
    await expect(shortFileBtn).toBeVisible();

    await hoverAnchor(page, longFileBtn);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_SKILL_FILE);
    await movePointerAway(page);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, shortFileBtn);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await movePointerAway(page);

    const a11y = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(a11y.violations).toEqual([]);
  });

  test('Workspace tiles align bidirectional labels, gate tooltips to overflow, and keep non-interactive tiles keyboard reachable only when clipped @scenario:workspace-tiles-overflow-and-rtl', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await page.addInitScript(() => {
      window.localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    });

    await page.route('**/api/agents**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/agents' && route.request().method() === 'GET') {
        await route.fulfill({
          json: {
            data: [
              {
                id: 'e2e_tile_agent_1',
                name: LONG_LATIN_TITLE,
                description: 'Platform infrastructure specialist description',
                model: 'mock-model-a',
                provider: 'Mock Provider A',
              },
              {
                id: 'e2e_tile_agent_2',
                name: ARABIC_TITLE,
                description: 'تحليل شامل للمستندات والتقارير المالية باللغة العربية.',
                model: 'mock-model-a',
                provider: 'Mock Provider A',
              },
              {
                id: 'e2e_tile_agent_3',
                name: SHORT_AGENT_TITLE,
                description: 'Short agent description',
                model: 'mock-model-a',
                provider: 'Mock Provider A',
              },
            ],
            has_more: false,
          },
        });
        return;
      }
      await route.continue();
    });

    await page.route('**/api/memories**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          json: {
            memories: [
              {
                key: LONG_LATIN_TITLE,
                value: 'Prefers concise structured technical explanations.',
                updated_at: '2026-07-01T00:00:00.000Z',
              },
              {
                key: ARABIC_TITLE,
                value: 'تفضيل الشرح المختصر باللغة العربية.',
                updated_at: '2026-07-01T00:00:00.000Z',
              },
              {
                key: SHORT_MEMORY_KEY,
                value: 'Short value',
                updated_at: '2026-07-01T00:00:00.000Z',
              },
            ],
            totalTokens: 50,
            tokenLimit: 10000,
            usagePercentage: 1,
          },
        });
        return;
      }
      await route.continue();
    });

    // 1. Interactive Agent tiles in RTL.
    await page.goto('/workspace/agents', { timeout: 20_000 });
    await setDirection(page, 'rtl');

    const longAgentTile = page.getByRole('button', {
      name: new RegExp(LONG_LATIN_TITLE.slice(0, 24)),
    });
    const arabicAgentTile = page.getByRole('button', {
      name: new RegExp(ARABIC_TITLE.slice(0, 18)),
    });
    const shortAgentTile = page.getByRole('button', { name: new RegExp(SHORT_AGENT_TITLE) });
    await expect(longAgentTile).toBeVisible({ timeout: 20_000 });
    await expect(arabicAgentTile).toBeVisible();
    await expect(shortAgentTile).toBeVisible();

    const longTitleSpan = longAgentTile.locator('[data-overflow-target]').first();
    const arabicTitleSpan = arabicAgentTile.locator('[data-overflow-target]').first();
    await expect(longTitleSpan).toHaveAttribute('dir', 'auto');
    await expect(longTitleSpan).toHaveCSS('direction', 'ltr');
    await expect(arabicTitleSpan).toHaveCSS('direction', 'rtl');
    // Title span carries no native title, while description retains its title.
    await expect(longTitleSpan).not.toHaveAttribute('title');
    await expect(
      longAgentTile.locator('[title="Platform infrastructure specialist description"]'),
    ).toHaveCount(1);

    await hoverAnchor(page, longAgentTile);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_LATIN_TITLE);
    await movePointerAway(page);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, shortAgentTile);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    // 2. Non-interactive MemoryTile: overflowing key gets tabindex="0", unclipped key gets none.
    await page.goto('/workspace/memories', { timeout: 20_000 });
    await setDirection(page, 'rtl');

    const longMemoryTitle = page.locator('span[dir="auto"]', { hasText: LONG_LATIN_TITLE }).first();
    const shortMemoryTitle = page
      .locator('span[dir="auto"]', { hasText: SHORT_MEMORY_KEY })
      .first();
    await expect(longMemoryTitle).toBeVisible({ timeout: 20_000 });
    await expect(shortMemoryTitle).toBeVisible();

    await expect(longMemoryTitle).toHaveAttribute('tabindex', '0');
    await expect(shortMemoryTitle).not.toHaveAttribute('tabindex', '0');

    await hoverAnchor(page, longMemoryTitle);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_LATIN_TITLE);
    await movePointerAway(page);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, shortMemoryTitle);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await movePointerAway(page);

    const a11y = await new AxeBuilder({ page })
      .include('main')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(a11y.violations).toEqual([]);
  });

  test('Model selector items keep LTR logical truncation, gate tooltips to overflow, and preserve keyboard search in RTL @scenario:model-items-rtl-and-overflow', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await page.route('**/api/models*', async (route) => {
      const response = await route.fetch();
      const models = (await response.json()) as Record<string, string[]>;
      const endpointParam = new URL(route.request().url()).searchParams.get('endpoint');
      if (endpointParam != null && endpointParam !== 'Mock Provider C') {
        await route.fulfill({ response, json: models });
        return;
      }
      const existing = models['Mock Provider C'] ?? ['mock-model-c'];
      await route.fulfill({
        response,
        json: {
          ...models,
          'Mock Provider C': [LONG_MODEL_ID, ...existing],
        },
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 20_000 });
    await setDirection(page, 'rtl');

    await modelSelectorTrigger(page).click();
    const search = page.locator('#model-search');
    await expect(search).toBeVisible({ timeout: 15_000 });

    // Search for the long model identifier so it renders in the listbox on desktop and mobile alike.
    await search.fill('gpt-5-enterprise');
    const longOption = page.getByRole('option', { name: new RegExp(LONG_MODEL_ID) }).first();
    await expect(longOption).toBeVisible({ timeout: 15_000 });

    const longLabel = longOption.locator('span[dir="ltr"]', { hasText: LONG_MODEL_ID }).first();
    await expect(longLabel).toBeVisible();
    await expect(longLabel).toHaveCSS('direction', 'ltr');

    // Hovering an overflowing model row opens the tooltip and moving the pointer away closes it.
    const longOverflows = await longLabel.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(longOverflows).toBe(true);
    await hoverAnchor(page, longOption);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_MODEL_ID);
    await movePointerAway(page);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    // Keyboard ArrowDown stays on the search combobox while advancing the active option.
    await search.press('ArrowDown');
    await expect(search).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_MODEL_ID);

    // Short model identifier does not show a tooltip on hover.
    await search.fill('mock-model-c');
    const shortOption = page.getByRole('option', { name: /mock-model-c/ }).first();
    await expect(shortOption).toBeVisible({ timeout: 15_000 });
    const shortLabel = shortOption.locator('span[dir="ltr"]', { hasText: 'mock-model-c' }).first();
    await hoverAnchor(page, shortLabel);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    // Popover does not overflow the viewport horizontally.
    const menuBox = await page.locator('[role="listbox"]').first().boundingBox();
    const viewport = page.viewportSize();
    expect(menuBox).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(-1);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewport!.width + 1);
  });

  test('FileContainer preserves stem and extension across long, pathological, BiDi, dotfile, and no-extension chips in LTR and RTL @scenario:file-chip-extension-and-bidi', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const convoId = 'e2e-file-chips-convo';
    await page.route(`**/api/convos/${convoId}`, (route) =>
      route.fulfill({
        json: {
          conversationId: convoId,
          title: 'File Chips E2E',
          endpoint: 'Mock Provider A',
          model: SHORT_MODEL_ID,
        },
      }),
    );
    await page.route(`**/api/messages/${convoId}*`, (route) =>
      route.fulfill({
        json: [
          {
            messageId: 'e2e-msg-files-1',
            conversationId: convoId,
            parentMessageId: '00000000-0000-0000-0000-000000000000',
            isCreatedByUser: true,
            sender: 'User',
            text: 'Review the attached files.',
            files: [
              { file_id: 'f1', filename: LONG_FILE_PDF, type: 'application/pdf', bytes: 2048 },
              { file_id: 'f2', filename: MIXED_FILE_CSV, type: 'text/csv', bytes: 4096 },
              {
                file_id: 'f3',
                filename: PATHOLOGICAL_EXT_FILE,
                type: 'application/octet-stream',
                bytes: 512,
              },
              { file_id: 'f4', filename: DOTFILE_NAME, type: 'text/plain', bytes: 128 },
              { file_id: 'f5', filename: NO_EXT_FILE, type: 'text/plain', bytes: 256 },
              { file_id: 'f6', filename: ARABIC_FILE_PDF, type: 'application/pdf', bytes: 1024 },
              { file_id: 'f7', filename: SHORT_JSON_FILE, type: 'application/json', bytes: 64 },
              {
                file_id: 'f8',
                filename: SHORT_XLSX_FILE,
                type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                bytes: 512,
              },
            ],
          },
        ],
      }),
    );

    await page.goto(`/c/${convoId}`, { timeout: 20_000 });

    const pdfChip = page.locator(`button[aria-label="${LONG_FILE_PDF}"]`);
    const csvChip = page.locator(`button[aria-label="${MIXED_FILE_CSV}"]`);
    const pathoChip = page.locator(`button[aria-label="${PATHOLOGICAL_EXT_FILE}"]`);
    const dotfileChip = page.locator(`button[aria-label="${DOTFILE_NAME}"]`);
    const noExtChip = page.locator(`button[aria-label="${NO_EXT_FILE}"]`);
    const arabicChip = page.locator(`button[aria-label="${ARABIC_FILE_PDF}"]`);
    const shortJsonChip = page.locator(`button[aria-label="${SHORT_JSON_FILE}"]`);
    const shortXlsxChip = page.locator(`button[aria-label="${SHORT_XLSX_FILE}"]`);

    await expect(pdfChip).toBeVisible({ timeout: 20_000 });
    await expect(csvChip).toBeVisible();
    await expect(pathoChip).toBeVisible();
    await expect(dotfileChip).toBeVisible();
    await expect(noExtChip).toBeVisible();
    await expect(arabicChip).toBeVisible();
    await expect(shortJsonChip).toBeVisible();
    await expect(shortXlsxChip).toBeVisible();

    for (const dir of ['ltr', 'rtl'] as const) {
      await setDirection(page, dir);

      // Long stem + short .pdf / .csv / Arabic .pdf: extension stays unclipped at the stem's
      // logical end while stem truncates (LTR -> right; Arabic RTL -> left).
      for (const [chip, ext, expectedStemDir] of [
        [pdfChip, '.pdf', 'ltr'],
        [csvChip, '.csv', 'ltr'],
        [arabicChip, '.pdf', 'rtl'],
      ] as const) {
        const metrics = await chip.evaluate((button) => {
          const wrapper = button.querySelector('span[dir="auto"]') as HTMLElement | null;
          const parts = Array.from(button.querySelectorAll<HTMLElement>('[data-overflow-target]'));
          return {
            textContent: button.textContent,
            titleOnName: wrapper?.getAttribute('title') ?? null,
            wrapperDir: wrapper ? getComputedStyle(wrapper).direction : null,
            parts: parts.map((el) => {
              const rect = el.getBoundingClientRect();
              return {
                tag: el.tagName,
                text: el.textContent,
                dir: getComputedStyle(el).direction,
                left: rect.left,
                right: rect.right,
                clientW: el.clientWidth,
                scrollW: el.scrollWidth,
              };
            }),
          };
        });
        expect(metrics.titleOnName).toBeNull();
        expect(metrics.wrapperDir).toBe(expectedStemDir);
        expect(metrics.parts).toHaveLength(2);
        expect(metrics.parts[1].tag).toBe('BDI');
        expect(metrics.parts[1].text).toBe(ext);
        expect(metrics.parts[1].dir).toBe('ltr');
        expect(metrics.parts[1].clientW).toBeGreaterThan(15);
        expect(metrics.parts[1].scrollW).toBeLessThanOrEqual(metrics.parts[1].clientW + 1);
        expect(metrics.parts[0].scrollW).toBeGreaterThan(metrics.parts[0].clientW + 1);
        if (expectedStemDir === 'rtl') {
          expect(metrics.parts[1].right).toBeLessThanOrEqual(metrics.parts[0].left + 1);
        } else {
          expect(metrics.parts[0].right).toBeLessThanOrEqual(metrics.parts[1].left + 1);
        }
      }

      // Pathological extension: both stem and extension stay visible; extension capped at <= 45%.
      const pathoMetrics = await pathoChip.evaluate((button) => {
        const wrapper = button.querySelector('span[dir="auto"]') as HTMLElement;
        const parts = Array.from(button.querySelectorAll<HTMLElement>('[data-overflow-target]'));
        return {
          wrapperW: wrapper.clientWidth,
          stemW: parts[0].clientWidth,
          extW: parts[1].clientWidth,
          extDir: getComputedStyle(parts[1]).direction,
        };
      });
      expect(pathoMetrics.extDir).toBe('ltr');
      expect(pathoMetrics.stemW).toBeGreaterThan(20);
      expect(pathoMetrics.extW).toBeGreaterThan(20);
      expect(pathoMetrics.extW).toBeLessThanOrEqual(pathoMetrics.wrapperW * 0.48 + 1);

      // Short filenames with proportionally long extensions (a.json, x.xlsx) stay fully visible
      // because the 45cqi cap resolves against the available filename column, not intrinsic width.
      for (const [chip, ext] of [
        [shortJsonChip, '.json'],
        [shortXlsxChip, '.xlsx'],
      ] as const) {
        const shortMetrics = await chip.evaluate((button) => {
          const parts = Array.from(button.querySelectorAll<HTMLElement>('[data-overflow-target]'));
          return parts.map((el) => ({
            text: el.textContent,
            clientW: el.clientWidth,
            scrollW: el.scrollWidth,
          }));
        });
        expect(shortMetrics).toHaveLength(2);
        expect(shortMetrics[1].text).toBe(ext);
        expect(shortMetrics[0].scrollW).toBeLessThanOrEqual(shortMetrics[0].clientW + 1);
        expect(shortMetrics[1].scrollW).toBeLessThanOrEqual(shortMetrics[1].clientW + 1);
      }

      // Dotfile and no-extension files stay single-piece without bogus splits.
      await expect(dotfileChip.locator('[data-overflow-target]')).toHaveCount(1);
      await expect(noExtChip.locator('[data-overflow-target]')).toHaveCount(1);
    }

    // Overflowing chip shows TooltipAnchor with full filename; unclipped short/dotfile/no-ext stay silent.
    await hoverAnchor(page, pdfChip);
    await expect(page.getByRole('tooltip')).toHaveText(LONG_FILE_PDF);
    await movePointerAway(page);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, shortJsonChip);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, dotfileChip);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await hoverAnchor(page, noExtChip);
    await page.waitForTimeout(350);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await movePointerAway(page);

    const a11y = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(a11y.violations).toEqual([]);
  });

  test('AutoRefillSettings localizes interval grouping, suppresses sentinel/absent timestamps to -, and preserves true refill dates @scenario:auto-refill-formatting-and-sentinels', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    let balancePayload: Record<string, unknown> = {
      tokenCredits: 12345678,
      autoRefillEnabled: true,
      refillAmount: 1000000,
      refillIntervalValue: 1284,
      refillIntervalUnit: 'hours',
      lastRefill: '1970-01-01T00:00:00.000Z',
      refillMode: 'add',
    };

    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({
        response,
        json: { ...config, balance: { enabled: true, startBalance: 100000, display: 'credits' } },
      });
    });
    await page.route('**/api/balance', (route) => route.fulfill({ json: balancePayload }));

    const openAccountSettings = async () => {
      await page.goto(NEW_CHAT_PATH, { timeout: 20_000 });
      await openSettings(page);
      const accountTab = page.getByRole('tab', { name: 'Account', exact: true });
      if (await accountTab.isVisible().catch(() => false)) {
        await accountTab.click();
      }
      const sectionHeading = page.getByRole('heading', { name: 'Auto-Refill Settings' });
      await expect(sectionHeading).toBeVisible({ timeout: 20_000 });
      return sectionHeading.locator('..');
    };

    // 1. Epoch sentinel + large interval (1284 -> 1,284; no 1970 / 1969 / Invalid Date).
    const sentinelSection = await openAccountSettings();
    await expect(sentinelSection).toContainText('1,284');
    await expect(sentinelSection).not.toContainText('1970');
    await expect(sentinelSection).not.toContainText('1969');
    await expect(sentinelSection).not.toContainText('Invalid Date');
    const dashes = sentinelSection.locator('span', { hasText: /^-$/ });
    await expect(dashes).toHaveCount(2);

    // Check RTL layout has no horizontal overflow in the settings panel.
    await setDirection(page, 'rtl');
    const overflowsRtl = await sentinelSection.evaluate(
      (el) => el.scrollWidth > el.clientWidth + 1,
    );
    expect(overflowsRtl).toBe(false);

    const a11y = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(a11y.violations).toEqual([]);

    // 2. Absent lastRefill: renders settings with '-' instead of error banner.
    balancePayload = {
      tokenCredits: 12345678,
      autoRefillEnabled: true,
      refillAmount: 1000000,
      refillIntervalValue: 1284,
      refillIntervalUnit: 'hours',
      refillMode: 'add',
    };
    const absentSection = await openAccountSettings();
    await expect(absentSection).toContainText('1,284');
    await expect(absentSection.locator('span', { hasText: /^-$/ })).toHaveCount(2);

    // 3. True positive timestamp: formats both Last Refill and Next Refill.
    balancePayload = {
      tokenCredits: 12345678,
      autoRefillEnabled: true,
      refillAmount: 1000000,
      refillIntervalValue: 1000,
      refillIntervalUnit: 'days',
      lastRefill: '2026-06-15T12:00:00.000Z',
      refillMode: 'add',
    };
    const validSection = await openAccountSettings();
    await expect(validSection).toContainText('1,000');
    await expect(validSection).toContainText('2026');
    await expect(validSection).toContainText('2029');
    await expect(validSection.locator('span', { hasText: /^-$/ })).toHaveCount(0);
  });
});
