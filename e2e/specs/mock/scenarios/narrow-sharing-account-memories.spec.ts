import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';
import { openMemoriesSettings } from './ui-scale.helpers';
import { openPanel } from './panels';

const LONG_NAME = 'Aleksandra Wiśniewska-Kowalczyk';
const LONG_EMAIL = 'bartholomew.fitzgerald@northwind-industries-holdings.example.com';
const LONG_AGENT_NAME = 'Benachrichtigungseinstellungen — Aleksandra Wiśniewska-Kowalczyk';

const SYNTHETIC_AGENT = {
  _id: '65b000000000000000000001',
  id: 'agent_synthetic_1',
  name: `${LONG_AGENT_NAME} Platform Agent`,
  description: 'Synthetic agent for sharing layout regression coverage.',
  provider: 'openAI',
  model: 'gpt-4o',
  author: '65a0000000000000000000aa',
};

const SYNTHETIC_PRINCIPALS = [
  {
    type: 'user',
    id: 'u-1',
    idOnTheSource: 'entra-u-1',
    name: LONG_NAME,
    email: LONG_EMAIL,
    source: 'entra',
    accessRoleId: 'agent_editor',
    viewInsights: true,
  },
  {
    type: 'group',
    id: 'g-1',
    idOnTheSource: 'entra-g-1',
    name: 'Benachrichtigungseinstellungen — Senior Product Design Engineering Team',
    email: 'ops@sub.department.region.example.test',
    source: 'entra',
    accessRoleId: 'agent_viewer',
    viewInsights: false,
  },
  {
    type: 'user',
    id: 'u-2',
    idOnTheSource: 'local-u-2',
    name: '   ',
    source: 'local',
    accessRoleId: 'agent_owner',
    isAdmin: true,
    viewInsights: true,
  },
  {
    type: 'user',
    id: 'u-3',
    idOnTheSource: 'local-u-3',
    name: 'Sam Lee',
    email: 'sam.lee.one@example.com',
    source: 'local',
    accessRoleId: 'agent_viewer',
    viewInsights: false,
  },
  {
    type: 'user',
    id: 'u-4',
    idOnTheSource: 'local-u-4',
    name: 'Sam Lee',
    email: 'sam.lee.two@northwind-industries-holdings.example.com',
    source: 'local',
    accessRoleId: 'agent_viewer',
    viewInsights: false,
  },
];

const AGENT_ROLES = [
  { accessRoleId: 'agent_viewer', name: 'Viewer', resourceType: 'agent' },
  { accessRoleId: 'agent_editor', name: 'Editor', resourceType: 'agent' },
  { accessRoleId: 'agent_owner', name: 'Owner', resourceType: 'agent' },
];

async function patchConfig(page: Page, overrides: Record<string, unknown>) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as Record<string, unknown>;
    const existingInterface = (data.interface as Record<string, unknown> | undefined) ?? {};
    const overrideInterface = (overrides.interface as Record<string, unknown> | undefined) ?? {};
    await route.fulfill({
      response,
      contentType: 'application/json',
      body: JSON.stringify({
        ...data,
        ...overrides,
        interface: { ...existingInterface, ...overrideInterface },
      }),
    });
  });
}

async function patchUser(page: Page, getOverrides: () => Record<string, unknown>) {
  const apply = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    const response = await route.fetch();
    const data = (await response.json()) as Record<string, unknown>;
    const overrides = getOverrides();
    const next =
      'user' in data && data.user && typeof data.user === 'object'
        ? { ...data, user: { ...(data.user as Record<string, unknown>), ...overrides } }
        : { ...data, ...overrides };
    await route.fulfill({
      response,
      contentType: 'application/json',
      body: JSON.stringify(next),
    });
  };
  await page.route(/\/api\/user(?:\?.*)?$/, apply);
  await page.route(/\/api\/auth\/refresh(?:\?.*)?$/, apply);
}

async function grantRolePermissions(page: Page, overrides: Record<string, unknown>) {
  await page.route('**/api/roles/*', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const data = (await response.json()) as Record<string, unknown>;
    const existing = (data.permissions as Record<string, unknown> | undefined) ?? {};
    await route.fulfill({
      response,
      contentType: 'application/json',
      body: JSON.stringify({
        ...data,
        permissions: { ...existing, ...overrides },
      }),
    });
  });
}

async function openShareDialog(page: Page) {
  await openPanel(page, 'agents', 'Agent Builder');
  const shareButton = page
    .locator('button[aria-label*="Share" i]')
    .filter({ visible: true })
    .first();
  if (!(await shareButton.isVisible().catch(() => false))) {
    const picker = page.getByRole('combobox', { name: 'Agent' }).filter({ visible: true }).first();
    await expect(picker).toBeVisible({ timeout: 10_000 });
    await picker.click();
    const option = page
      .getByText('Benachrichtigungseinstellungen', { exact: false })
      .filter({ visible: true })
      .first();
    await expect(option).toBeVisible({ timeout: 10_000 });
    await option.click();
  }
  await expect(shareButton).toBeVisible({ timeout: 10_000 });
  await shareButton.click();
  const dialog = page.locator('[role="dialog"][data-state="open"]');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByText('Sam Lee').first()).toBeVisible({ timeout: 10_000 });
  return dialog;
}

test.describe('narrow sharing, account, and memories controls', () => {
  test('account menu truncates long identifiers, falls back from blank names, and stabilizes Event Connections arrival @scenario:account-menu-identifiers-and-events-stability', async ({
    page,
  }) => {
    let accessCalls = 0;
    let releaseEventsAccess: (() => void) | null = null;
    const eventsGate = new Promise<void>((resolve) => {
      releaseEventsAccess = resolve;
    });

    let userOverrides: Record<string, unknown> = { name: LONG_NAME, email: LONG_EMAIL };
    await patchConfig(page, { agentEventsEnabled: true, interface: { sidebarLabels: true } });
    await patchUser(page, () => userOverrides);
    await page.route(/\/api\/agents\/events\/setup\/access(?:\?.*)?$/, async (route) => {
      accessCalls += 1;
      await eventsGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ read: true, manage: true }),
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await openSidebar(page);
    const navUser = page.getByTestId('nav-user').filter({ visible: true }).first();
    await expect(navUser).toBeVisible();
    expect(accessCalls).toBe(0);

    if ((page.viewportSize()?.width ?? 0) > 768) {
      const normalTransition = await navUser.evaluate(
        (el) => getComputedStyle(el).transitionProperty,
      );
      expect(normalTransition).not.toContain('all');
      expect(normalTransition).toContain('background-color');

      const boxBeforeHover = await navUser.boundingBox();
      await navUser.hover();
      const boxAfterHover = await navUser.boundingBox();
      expect(boxBeforeHover).not.toBeNull();
      expect(boxAfterHover).not.toBeNull();
      expect(
        Math.abs((boxAfterHover?.width ?? 0) - (boxBeforeHover?.width ?? 0)),
      ).toBeLessThanOrEqual(0.5);
      expect(
        Math.abs((boxAfterHover?.height ?? 0) - (boxBeforeHover?.height ?? 0)),
      ).toBeLessThanOrEqual(0.5);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      const reducedTransition = await navUser.evaluate(
        (el) => getComputedStyle(el).transitionProperty,
      );
      expect(reducedTransition).toBe('none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }

    await navUser.click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(page.getByTestId('nav-event-connections-loading')).toBeVisible();
    expect(accessCalls).toBe(1);

    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
          .map((animation) => animation.finished.catch(() => null)),
      ),
    );

    const settingsItem = page.getByTestId('nav-settings');
    const logoutItem = menu.getByRole('menuitem', { name: 'Log out' });
    const settingsBefore = await settingsItem.boundingBox();
    const logoutBefore = await logoutItem.boundingBox();
    expect(settingsBefore).not.toBeNull();
    expect(logoutBefore).not.toBeNull();

    releaseEventsAccess?.();
    await expect(page.getByTestId('nav-event-connections')).toBeVisible();
    await expect(page.getByTestId('nav-event-connections-loading')).toBeHidden();

    const settingsAfter = await settingsItem.boundingBox();
    const logoutAfter = await logoutItem.boundingBox();
    expect(Math.abs((settingsAfter?.y ?? 0) - (settingsBefore?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((logoutAfter?.y ?? 0) - (logoutBefore?.y ?? 0))).toBeLessThanOrEqual(1);

    const emailNote = menu.getByRole('note');
    const menuBox = await menu.boundingBox();
    const emailBox = await emailNote.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(emailBox).not.toBeNull();
    expect((emailBox?.x ?? 0) + (emailBox?.width ?? 0)).toBeLessThanOrEqual(
      (menuBox?.x ?? 0) + (menuBox?.width ?? 0) + 1,
    );
    expect(await menu.locator('[title]').count()).toBe(0);

    await emailNote.hover();
    await expect(page.getByRole('tooltip')).toContainText(LONG_EMAIL);

    const items = menu.getByRole('menuitem');
    await items.first().focus();
    const count = await items.count();
    for (let step = 1; step < count; step++) {
      await page.keyboard.press('ArrowDown');
      await expect(menu.locator(':focus')).toHaveRole('menuitem');
    }

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    userOverrides = { name: '   ', username: '', email: '   ' };
    await page.reload({ timeout: 15_000 });
    await openSidebar(page);
    const fallbackTrigger = page.getByTestId('nav-user').filter({ visible: true }).first();
    await expect(fallbackTrigger).toBeVisible();
    if ((page.viewportSize()?.width ?? 0) > 768) {
      await expect(fallbackTrigger).toContainText('USER');
    }
    await fallbackTrigger.click();
    const fallbackMenu = page.getByRole('menu');
    await expect(fallbackMenu).toBeVisible();
    await expect(fallbackMenu.getByRole('note')).toHaveText('USER');
  });

  test('memories cards cap long agent badges and UsageRing keeps over-100% text inside the ring @scenario:memories-card-and-usage-ring', async ({
    page,
  }) => {
    await patchConfig(page, { interface: { memories: true } });
    await grantRolePermissions(page, {
      MEMORIES: { USE: true, CREATE: true, UPDATE: true, READ: true, OPT_OUT: true },
    });
    await page.route('**/api/memories', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          memories: [
            {
              _id: 'mem-blank',
              key: '   ',
              value: 'Whitespace key fallback with an extremely long agent badge name.',
              updated_at: '2026-12-03T12:00:00.000Z',
              tokenCount: 400,
              agentId: 'agent_long_1',
              agentName: LONG_AGENT_NAME,
            },
            {
              _id: 'mem-long',
              key: 'preferred_communication_style_and_architecture_guidelines',
              value: `${LONG_EMAIL} prefers crisp diffs.`,
              updated_at: '2026-12-04T00:00:00.000Z',
              tokenCount: 500,
              agentId: 'agent_long_2',
              agentName: LONG_EMAIL,
            },
          ],
          totalTokens: 1420,
          tokenLimit: 1000,
          usagePercentage: 142,
        }),
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await openMemoriesSettings(page);

    const ring = page.locator('[role="img"][aria-label*="142%"]').first();
    await expect(ring).toBeVisible({ timeout: 10_000 });
    await expect(ring).toContainText('99%+');
    expect(await ring.getAttribute('aria-label')).toContain('1,420');
    expect(await ring.getAttribute('aria-label')).toContain('1,000');

    const ringMetrics = await ring.evaluate((node) => {
      const circles = node.querySelectorAll('circle');
      const circle = circles[0];
      const progressCircle = circles[1];
      const span = node.querySelector('span');
      const ringBox = node.getBoundingClientRect();
      const spanBox = span?.getBoundingClientRect();
      const r = Number(circle?.getAttribute('r') || 12);
      const sw = Number(circle?.getAttribute('stroke-width') || 2.5);
      const scale = ringBox.width / 32;
      return {
        innerDiameterPx: 2 * (r - sw / 2) * scale,
        textWidthPx: spanBox?.width ?? 0,
        truncated: span ? span.scrollWidth > span.clientWidth : true,
        transitionProperty: progressCircle
          ? getComputedStyle(progressCircle).transitionProperty
          : '',
      };
    });
    expect(ringMetrics.truncated).toBe(false);
    expect(ringMetrics.textWidthPx).toBeLessThanOrEqual(ringMetrics.innerDiameterPx);
    expect(ringMetrics.transitionProperty).toBe('stroke-dashoffset');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedRingTransition = await ring.evaluate((node) => {
      const progressCircle = node.querySelectorAll('circle')[1];
      return progressCircle ? getComputedStyle(progressCircle).transitionProperty : '';
    });
    expect(reducedRingTransition).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    const longCard = page
      .locator('.group')
      .filter({ hasText: 'preferred_communication_style_and_architecture_guidelines' })
      .first();
    await expect(longCard).toBeVisible();
    await expect(page.getByText('Memory', { exact: true }).first()).toBeVisible();
    await longCard.hover();

    const cardMetrics = await longCard.evaluate((card) => {
      const cardRect = card.getBoundingClientRect();
      const row1 = card.firstElementChild as HTMLElement | null;
      const keySpan = row1?.querySelector('span');
      const buttons = Array.from(card.querySelectorAll('button')).map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          rightOverflow: rect.right - cardRect.right,
          leftOverflow: cardRect.left - rect.left,
        };
      });
      return {
        keyWidth: keySpan?.getBoundingClientRect().width ?? 0,
        row1Overflow: row1 ? Math.max(0, row1.scrollWidth - row1.clientWidth) : 0,
        titleAttrs: card.querySelectorAll('[title]').length,
        buttons,
      };
    });

    expect(cardMetrics.keyWidth).toBeGreaterThan(20);
    expect(cardMetrics.row1Overflow).toBeLessThanOrEqual(1);
    expect(cardMetrics.titleAttrs).toBe(0);
    expect(cardMetrics.buttons.length).toBeGreaterThanOrEqual(2);
    for (const button of cardMetrics.buttons) {
      expect(button.rightOverflow).toBeLessThanOrEqual(1);
      expect(button.leftOverflow).toBeLessThanOrEqual(1);
    }
  });

  test('sharing dialog keeps distinct principal emails, single-line Entra ID, clear narrow controls, and opaque footer @scenario:sharing-narrow-principals-and-footer', async ({
    page,
  }) => {
    await patchConfig(page, { insightsEnabled: true, interface: { agents: true } });
    await patchUser(page, () => ({ role: 'ADMIN' }));
    await grantRolePermissions(page, {
      AGENTS: { USE: true, CREATE: true, SHARED_GLOBAL: true },
      PEOPLE_PICKER: { VIEW_USERS: true, VIEW_GROUPS: true, VIEW_ROLES: true },
    });
    await page.route(/\/api\/agents(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: [SYNTHETIC_AGENT], has_more: false }),
      });
    });
    await page.route(
      new RegExp(`/api/agents/${SYNTHETIC_AGENT.id}(?:/expanded)?(?:\\?.*)?$`),
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(SYNTHETIC_AGENT),
        });
      },
    );
    await page.route(/\/api\/access-roles\//, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(AGENT_ROLES),
      });
    });
    await page.route(/\/api\/permissions\/agent\/(?:[^/]+\/)?roles(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(AGENT_ROLES),
      });
    });
    await page.route(/\/api\/permissions\/agent\/[^/]+\/effective(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ permissionBits: 15 }),
      });
    });
    await page.route(
      new RegExp(`/api/permissions/agent/${SYNTHETIC_AGENT._id}(?:\\?.*)?$`),
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            principals: SYNTHETIC_PRINCIPALS,
            public: false,
            publicAccessRoleId: 'agent_viewer',
          }),
        });
      },
    );

    for (const viewport of [
      { width: 780, height: 800 },
      { width: 650, height: 800 },
      { width: 320, height: 568 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
      const dialog = await openShareDialog(page);

      await expect(dialog.getByText('sam.lee.one@example.com')).toBeVisible();
      await expect(
        dialog.getByText('sam.lee.two@northwind-industries-holdings.example.com'),
      ).toBeVisible();
      await expect(dialog.getByText('Unknown', { exact: true })).toBeVisible();

      const metrics = await dialog.evaluate((node) => {
        const dialogRect = node.getBoundingClientRect();
        const title = node.querySelector('h2');
        const closeButton = Array.from(node.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Close',
        );
        const titleRect = title?.getBoundingClientRect();
        const closeRect = closeButton?.getBoundingClientRect();
        const titleCloseOverlap =
          titleRect && closeRect
            ? Math.max(
                0,
                Math.min(titleRect.right, closeRect.right) -
                  Math.max(titleRect.left, closeRect.left),
              )
            : 0;

        const saveButton = node.querySelector('button[aria-label="Save"]');
        const footer = saveButton?.parentElement?.parentElement;
        const footerStyle = footer ? getComputedStyle(footer) : null;

        const entraHeights = Array.from(node.querySelectorAll('span'))
          .filter((span) => span.textContent?.trim() === 'Entra ID')
          .map((span) => span.getBoundingClientRect().height);

        const cards = Array.from(node.querySelectorAll('[class*="rounded-xl"][class*="border"]'))
          .filter(
            (card) =>
              card.textContent?.includes('Sam Lee') ||
              card.textContent?.includes('Aleksandra') ||
              card.textContent?.includes('Unknown'),
          )
          .map((card) => {
            const buttons = Array.from(card.querySelectorAll('button'));
            let overlap = 0;
            for (let i = 0; i < buttons.length; i++) {
              for (let j = i + 1; j < buttons.length; j++) {
                const a = buttons[i].getBoundingClientRect();
                const b = buttons[j].getBoundingClientRect();
                const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
                const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
                if (ox > 0 && oy > 0) {
                  overlap = Math.max(overlap, Math.min(ox, oy));
                }
              }
            }
            const maxRightOverflow = buttons.reduce(
              (max, button) =>
                Math.max(max, button.getBoundingClientRect().right - dialogRect.right),
              0,
            );
            return {
              scrollOverflow: Math.max(0, card.scrollWidth - card.clientWidth),
              buttonOverlap: overlap,
              maxRightOverflow,
            };
          });

        return {
          titleCloseOverlap,
          titleAttrs: node.querySelectorAll('[title]').length,
          footerBg: footerStyle?.backgroundColor ?? '',
          footerBorderTopWidth: footerStyle?.borderTopWidth ?? '',
          entraHeights,
          cards,
        };
      });

      expect(metrics.titleCloseOverlap).toBe(0);
      expect(metrics.titleAttrs).toBe(0);
      expect(metrics.footerBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(metrics.footerBorderTopWidth).not.toBe('0px');
      expect(metrics.entraHeights.length).toBeGreaterThan(0);
      for (const height of metrics.entraHeights) {
        expect(height).toBeLessThanOrEqual(24);
      }
      expect(metrics.cards.length).toBeGreaterThanOrEqual(4);
      for (const card of metrics.cards) {
        expect(card.scrollOverflow).toBeLessThanOrEqual(1);
        expect(card.buttonOverlap).toBe(0);
        expect(card.maxRightOverflow).toBeLessThanOrEqual(1);
      }
    }
  });
});
