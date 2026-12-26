import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH, modelSelectorTrigger } from '../helpers';
import { closeSettingsButton, openAppearanceSettings } from './ui-scale.helpers';

/**
 * Shared primitives (`Button`, `Dropdown`, `Progress`, `Tabs`, `composer`, `AnimatedSearchInput`,
 * legacy `DataTable`), chat controls (`RunCode`, `ActionButton`, `Header`, `Composer/Bar`,
 * `CustomMenu`), and `ScrollToBottom` (`scroll-animation-*`) must avoid broad `transition-all`
 * declarations, `ease-in` exit curves, `24px` blur/gradient repaint loops, unbounded row stagger,
 * and reduced-motion leaks.
 */
test.describe.configure({ timeout: 120_000 });

const CHAT_CONVO_ID = '33333333-3333-4333-8333-333333333333';

function buildLongCodeConversation() {
  const messages = [];
  let parent = '00000000-0000-0000-0000-000000000000';
  for (let i = 1; i <= 10; i++) {
    const userId = `ts-user-${i}`;
    const assistantId = `ts-asst-${i}`;
    messages.push({
      messageId: userId,
      conversationId: CHAT_CONVO_ID,
      parentMessageId: parent,
      sender: 'User',
      text: `Prompt turn ${i}: verify narrowed transitions across chat chrome and code blocks.`,
      isCreatedByUser: true,
      endpoint: 'agents',
      createdAt: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`,
    });
    messages.push({
      messageId: assistantId,
      conversationId: CHAT_CONVO_ID,
      parentMessageId: userId,
      sender: 'Assistant',
      text: `Turn ${i} summary.\n\n\`\`\`python\nprint("turn ${i}")\n\`\`\`\n\nDetailed paragraphs verifying stable layout geometry across light, dark, mobile, RTL, UI scale, and reduced motion.`,
      isCreatedByUser: false,
      endpoint: 'agents',
      createdAt: `2026-12-01T10:${String(i).padStart(2, '0')}:05.000Z`,
    });
    parent = assistantId;
  }
  return messages;
}

async function mockLongConversation(page: Page) {
  await page.route(`**/api/convos/${CHAT_CONVO_ID}*`, (route) =>
    route.fulfill({
      json: {
        conversationId: CHAT_CONVO_ID,
        title: 'Transition Sweep Thread',
        endpoint: 'agents',
      },
    }),
  );
  await page.route(`**/api/messages/${CHAT_CONVO_ID}*`, (route) =>
    route.fulfill({ json: buildLongCodeConversation() }),
  );
  await page.route(`**/api/convos/${CHAT_CONVO_ID}/subagents*`, (route) =>
    route.fulfill({ json: { children: [] } }),
  );
  await page.route(`**/api/convos/${CHAT_CONVO_ID}/background-tasks*`, (route) =>
    route.fulfill({ json: { tasks: [] } }),
  );
}

test('Landing composer, chat header, and code-block actions avoid transition-all and honor reduced motion @scenario:chat-and-landing-narrow-transitions', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const surface = page.getByTestId('composer-surface');
  await expect(surface).toBeVisible({ timeout: 15000 });

  const landingState = await page.evaluate(() => {
    const form = document.querySelector('form');
    const band = document.querySelector('[data-composer-band]');
    const composerSurface = document.querySelector('[data-testid="composer-surface"]');
    const sendBtn = document.querySelector('[data-testid="send-button"]');
    const read = (el: Element | null) => {
      if (!el) {
        return null;
      }
      const cs = getComputedStyle(el);
      return {
        tp: cs.transitionProperty,
        td: cs.transitionDuration,
        cls: el.className,
      };
    };
    return {
      form: read(form),
      band: read(band),
      surface: read(composerSurface),
      sendBtn: read(sendBtn),
    };
  });

  // composerClearance must not clobber composerPlacementTransition with transition-all
  expect(landingState.form?.tp).toBe('max-width, margin-bottom');
  expect(landingState.form?.cls).not.toContain('transition-all');
  expect(landingState.band?.cls).not.toContain('transition-all');
  expect(landingState.surface?.tp).not.toBe('all');
  expect(landingState.surface?.tp).toContain('box-shadow');
  expect(landingState.sendBtn?.tp).not.toBe('all');

  // Verify reduced motion suppresses composer and form transitions
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const landingReduced = await page.evaluate(() => {
    const form = document.querySelector('form');
    const composerSurface = document.querySelector('[data-testid="composer-surface"]');
    const sendBtn = document.querySelector('[data-testid="send-button"]');
    return {
      formTp: form ? getComputedStyle(form).transitionProperty : null,
      surfaceTp: composerSurface ? getComputedStyle(composerSurface).transitionProperty : null,
      sendTp: sendBtn ? getComputedStyle(sendBtn).transitionProperty : null,
    };
  });
  expect(landingReduced.formTp).toBe('none');
  expect(landingReduced.surfaceTp).toBe('none');
  expect(landingReduced.sendTp).toBe('none');

  // Navigate to a long code conversation and verify ActionButton/RunCode/Header controls
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mockLongConversation(page);
  await page.goto(`/c/${CHAT_CONVO_ID}`, { timeout: 15000 });
  const copyCodeBtn = page.getByRole('button', { name: /Copy/i }).first();
  await expect(copyCodeBtn).toBeVisible({ timeout: 15000 });

  const chatControls = await page.evaluate(() => {
    const targets = Array.from(
      document.querySelectorAll(
        'button[aria-label*="Copy"], button[aria-label*="Download"], button[aria-label*="Run"], #export-menu-button, [data-testid="header-background-tasks-button"]',
      ),
    );
    const bad: Array<{ label: string; tp: string; cls: string }> = [];
    for (const el of targets) {
      const cs = getComputedStyle(el);
      if (cs.transitionProperty === 'all' && cs.transitionDuration !== '0s') {
        bad.push({
          label: el.getAttribute('aria-label') || el.id,
          tp: cs.transitionProperty,
          cls: el.className,
        });
      }
      for (const child of Array.from(el.querySelectorAll('span'))) {
        const ccs = getComputedStyle(child);
        if (ccs.transitionProperty === 'all' && ccs.transitionDuration !== '0s') {
          bad.push({
            label: `${el.getAttribute('aria-label') || el.id} > span`,
            tp: ccs.transitionProperty,
            cls: child.className,
          });
        }
      }
    }
    return { checkedCount: targets.length, bad };
  });

  expect(chatControls.checkedCount).toBeGreaterThan(0);
  expect(chatControls.bad).toEqual([]);
});

test('Scroll-to-bottom uses ease-out exit curve synchronized with its 300ms/180ms enter/exit lifecycle @scenario:scroll-button-ease-out-exit-timing', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mockLongConversation(page);
  await page.goto(`/c/${CHAT_CONVO_ID}`, { timeout: 15000 });
  const pane = page.locator('[data-chat-pane="0"]').first();
  await expect(pane).toBeVisible({ timeout: 15000 });
  await expect(page.locator('code').first()).toBeVisible({ timeout: 15000 });

  const normalStyles = await page.evaluate(() => {
    const read = (cls: string) => {
      const el = document.createElement('div');
      el.className = cls;
      document.body.appendChild(el);
      const cs = getComputedStyle(el);
      const out = {
        tp: cs.transitionProperty,
        td: cs.transitionDuration,
        ttf: cs.transitionTimingFunction,
      };
      el.remove();
      return out;
    };
    return {
      enterActive: read('scroll-animation-enter-active'),
      exitActive: read('scroll-animation-exit-active'),
    };
  });

  expect(normalStyles.enterActive.tp).toBe('opacity, transform');
  expect(normalStyles.enterActive.td).toBe('0.3s, 0.3s');
  expect(normalStyles.enterActive.ttf).toBe(
    'cubic-bezier(0.22, 1, 0.36, 1), cubic-bezier(0.22, 1, 0.36, 1)',
  );
  expect(normalStyles.exitActive.tp).toBe('opacity, transform');
  expect(normalStyles.exitActive.td).toBe('0.18s, 0.18s');
  expect(normalStyles.exitActive.ttf).toBe(
    'cubic-bezier(0.22, 1, 0.36, 1), cubic-bezier(0.22, 1, 0.36, 1)',
  );
  expect(normalStyles.exitActive.ttf).not.toContain('cubic-bezier(0.4, 0, 1, 1)');

  // Scroll up to Turn 1 to mount and settle the floating Scroll to bottom control (excluding the nav rail marker)
  await page
    .getByText('Prompt turn 1: verify narrowed transitions across chat chrome and code blocks.', {
      exact: true,
    })
    .scrollIntoViewIfNeeded();
  const scrollBtn = page
    .getByRole('button', { name: 'Scroll to bottom' })
    .and(page.locator(':not([data-msg-id])'));
  await expect(scrollBtn).toBeVisible({ timeout: 10000 });
  await expect(scrollBtn).toBeEnabled({ timeout: 5000 });
  await scrollBtn.click();
  await expect(scrollBtn).toBeHidden({ timeout: 5000 });

  // Reduced motion drops transform and completes opacity fade within the 180ms exit window
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedStyles = await page.evaluate(() => {
    const el = document.createElement('div');
    el.className = 'scroll-animation-exit-active';
    document.body.appendChild(el);
    const cs = getComputedStyle(el);
    const out = {
      tp: cs.transitionProperty,
      td: cs.transitionDuration,
      transform: cs.transform,
    };
    el.remove();
    return out;
  });
  expect(reducedStyles.tp).toBe('opacity');
  expect(reducedStyles.td).toBe('0.15s');
  expect(reducedStyles.transform).toBe('none');
});

test('Settings Dropdown and ModelSelector CustomMenu floating label avoid transition-all and layout top animation in LTR and RTL @scenario:dropdown-and-menu-floating-label-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByTestId('composer-surface')).toBeVisible({ timeout: 15000 });

  // 1. ModelSelector CustomMenu floating combobox label (LTR and RTL)
  const trigger = modelSelectorTrigger(page);
  await expect(trigger).toBeVisible({ timeout: 10000 });
  await trigger.click();

  const searchInput = page.locator('#model-search');
  await expect(searchInput).toBeVisible({ timeout: 10000 });
  const label = searchInput.locator('~ label').first();
  await expect(label).toBeVisible();

  const resting = await label.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      tp: cs.transitionProperty,
      top: cs.top,
      translate: cs.translate,
      scale: cs.scale,
    };
  });
  expect(resting.tp).toContain('translate');
  expect(resting.tp).toContain('scale');
  expect(resting.tp).not.toBe('all');

  await label.evaluate((el) => {
    const record: string[] = [];
    (el as HTMLElement & { __ranTransitions?: string[] }).__ranTransitions = record;
    el.addEventListener('transitionrun', (event) => {
      record.push((event as TransitionEvent).propertyName);
    });
  });

  await searchInput.fill('mock');
  await expect.poll(async () => label.evaluate((el) => getComputedStyle(el).scale)).toBe('0.857');
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toMatch(/^-4px\s/);

  const liftedLtr = await label.evaluate((el) => {
    const cs = getComputedStyle(el);
    const ran = (el as HTMLElement & { __ranTransitions?: string[] }).__ranTransitions ?? [];
    return {
      top: cs.top,
      translate: cs.translate,
      scale: cs.scale,
      layoutRan: ran.filter((prop) => prop === 'top' || prop === 'left' || prop === 'right'),
    };
  });
  expect(liftedLtr.top).toBe(resting.top);
  expect(liftedLtr.layoutRan).toEqual([]);
  expect(liftedLtr.scale).toBe('0.857');

  // RTL check: origin flips to right edge and translate X settles positive
  await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toMatch(/^4px\s/);
  await page.evaluate(() => document.documentElement.removeAttribute('dir'));

  await searchInput.fill('');
  await expect
    .poll(async () => label.evaluate((el) => getComputedStyle(el).translate))
    .toBe('none');
  await page.keyboard.press('Escape');

  // 2. Settings Dropdown computed transitionProperty
  await openAppearanceSettings(page);
  const combobox = page.locator('[role="dialog"] [role="combobox"]').first();
  await expect(combobox).toBeVisible({ timeout: 10000 });

  const dropdownNormal = await combobox.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { tp: cs.transitionProperty, td: cs.transitionDuration, cls: el.className };
  });
  expect(dropdownNormal.cls).not.toContain('transition-all');
  expect(dropdownNormal.tp).not.toBe('all');
  expect(dropdownNormal.tp).toContain('background-color');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const dropdownReduced = await combobox.evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(dropdownReduced).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await closeSettingsButton(page).click();
  await expect(closeSettingsButton(page)).toBeHidden({ timeout: 5000 });
});

test('Exported AnimatedSearchInput, legacy DataTable, shared primitives, and legacy CSS buttons emit narrow transitions and obey reduced motion @scenario:exported-search-and-datatable-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByTestId('composer-surface')).toBeVisible({ timeout: 15000 });

  const probe = await page.evaluate(() => {
    const read = (tag: string, cls: string) => {
      const el = document.createElement(tag);
      el.className = cls;
      document.body.appendChild(el);
      const cs = getComputedStyle(el);
      const out = {
        tp: cs.transitionProperty,
        td: cs.transitionDuration,
        anim: cs.animationName,
        scale: cs.scale,
      };
      el.remove();
      return out;
    };

    return {
      searchInput: read(
        'input',
        'transition-[color,background-color,border-color,box-shadow] duration-theme-fast motion-reduce:transition-none',
      ),
      searchIndicator: read(
        'div',
        'scale-95 transition-[opacity,scale] duration-theme-fast motion-reduce:transition-none',
      ),
      searchPing: read('div', 'animate-ping motion-reduce:animate-none'),
      dataTableRow: read(
        'tr',
        'transition-[background-color,opacity] duration-theme-fast motion-reduce:transition-none',
      ),
      progressIndicator: read(
        'div',
        'transition-[transform,background-color,visibility] duration-theme-normal motion-reduce:transition-none',
      ),
      tabsTrigger: read(
        'button',
        'transition-[color,background-color,border-color,box-shadow,opacity] duration-theme-fast motion-reduce:transition-none',
      ),
      btnLegacy: read('button', 'btn'),
      btnNeutral: read('button', 'btn-neutral'),
      customBtn: read('button', 'custom-btn'),
      foldEasing: read('span', 'animate-in duration-300 animation-ease-fold transition-none'),
    };
  });

  expect(probe.searchInput.tp).toBe('color, background-color, border-color, box-shadow');
  expect(probe.searchIndicator.tp).toBe('opacity, scale');
  expect(probe.searchIndicator.scale).toBe('0.95');
  expect(probe.searchPing.anim).toBe('ping');
  expect(probe.dataTableRow.tp).toBe('background-color, opacity');
  expect(probe.progressIndicator.tp).toBe('transform, background-color, visibility');
  expect(probe.tabsTrigger.tp).toBe('color, background-color, border-color, box-shadow, opacity');
  expect(probe.btnLegacy.tp).toBe('background-color, border-color, color, box-shadow, opacity');
  expect(probe.btnNeutral.tp).toBe('background-color, border-color, color, box-shadow, opacity');
  expect(probe.customBtn.tp).toBe('background-color, border-color, color, box-shadow, opacity');
  expect(probe.foldEasing.tp).toBe('none');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await page.evaluate(() => {
    const read = (tag: string, cls: string) => {
      const el = document.createElement(tag);
      el.className = cls;
      document.body.appendChild(el);
      const cs = getComputedStyle(el);
      const out = { tp: cs.transitionProperty, anim: cs.animationName };
      el.remove();
      return out;
    };
    return {
      searchInput: read(
        'input',
        'transition-[color,background-color,border-color,box-shadow] duration-theme-fast motion-reduce:transition-none',
      ),
      searchPing: read('div', 'animate-ping motion-reduce:animate-none'),
      dataTableRow: read(
        'tr',
        'transition-[background-color,opacity] duration-theme-fast motion-reduce:transition-none',
      ),
      btnLegacy: read('button', 'btn'),
      btnNeutral: read('button', 'btn-neutral'),
    };
  });

  expect(reduced.searchInput.tp).toBe('none');
  expect(reduced.searchPing.anim).toBe('none');
  expect(reduced.dataTableRow.tp).toBe('none');
  expect(reduced.btnLegacy.tp).toBe('none');
  expect(reduced.btnNeutral.tp).toBe('none');
});

const COPYLINK_AGENT = {
  id: 'agent_transition_sweep_copylink',
  name: 'Transition Sweep CopyLink Agent',
  description: 'Synthetic marketplace agent verifying narrowed CopyLink label slide motion.',
  provider: 'Mock Provider A',
  model: 'mock-model-a',
  category: 'general',
  authorName: 'Test User',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

test('Agent detail CopyLink label slots use transition-slide, preserve keyboard focus across copy/close, and honor reduced motion @scenario:copylink-label-slide-motion', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => undefined,
      },
    });
  });

  await page.route('**/api/agents/categories*', (route) =>
    route.fulfill({ json: [{ value: 'general', label: 'General', count: 1 }] }),
  );
  await page.route(`**/api/agents/${COPYLINK_AGENT.id}*`, (route) =>
    route.fulfill({ json: COPYLINK_AGENT }),
  );
  await page.route('**/api/agents/marketplace*', (route) =>
    route.fulfill({ json: { data: [COPYLINK_AGENT], has_more: false, after: null } }),
  );
  await page.route(/\/api\/agents(\?.*)?$/, (route) => {
    if (route.request().method() !== 'GET') {
      return route.continue();
    }
    return route.fulfill({ json: { data: [COPYLINK_AGENT], has_more: false, after: null } });
  });

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/agents/all', { timeout: 15000 });
  const cardTrigger = page.getByRole('button', { name: COPYLINK_AGENT.name, exact: true });
  await expect(cardTrigger).toBeVisible({ timeout: 15000 });
  await cardTrigger.click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  const copyBtn = dialog.getByRole('button', { name: /Copy link|Link copied/i });
  await expect(copyBtn).toBeVisible({ timeout: 10000 });

  const readSlots = () =>
    copyBtn.evaluate((btn) => {
      const wrapper = btn.querySelector('span[aria-hidden="true"].grid');
      const slots = wrapper ? Array.from(wrapper.children) : [];
      return slots.map((el) => {
        const cs = getComputedStyle(el);
        return {
          tp: cs.transitionProperty,
          td: cs.transitionDuration,
          opacity: cs.opacity,
          translate: cs.translate,
          cls: el.className,
        };
      });
    });

  const beforeNormal = await readSlots();
  expect(beforeNormal).toHaveLength(2);
  for (const slot of beforeNormal) {
    expect(slot.tp).toBe('opacity, translate');
    expect(slot.td).toBe('0.3s');
    expect(slot.cls).toContain('transition-slide');
    expect(slot.cls).toContain('motion-reduce:transition-none');
    expect(slot.cls).not.toContain('transition-all');
  }

  await copyBtn.evaluate((btn) => {
    const wrapper = btn.querySelector('span[aria-hidden="true"].grid');
    const ran: string[] = [];
    (btn as HTMLElement & { __slotRuns?: string[] }).__slotRuns = ran;
    for (const slot of Array.from(wrapper?.children ?? [])) {
      slot.addEventListener('transitionrun', (event) => {
        ran.push((event as TransitionEvent).propertyName);
      });
    }
  });

  await copyBtn.focus();
  await expect(copyBtn).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(copyBtn).toHaveAttribute('aria-label', /Link copied/i);
  await expect(copyBtn).toBeFocused();
  await expect(dialog.locator('[role="status"]').filter({ hasText: /Link copied/i })).toHaveCount(
    1,
  );
  await expect
    .poll(async () => {
      const slots = await readSlots();
      return {
        idleOpacity: slots[0]?.opacity,
        copiedOpacity: slots[1]?.opacity,
        copiedTranslate: slots[1]?.translate,
      };
    })
    .toEqual({ idleOpacity: '0', copiedOpacity: '1', copiedTranslate: '0px' });

  const ranProps = await copyBtn.evaluate(
    (btn) => (btn as HTMLElement & { __slotRuns?: string[] }).__slotRuns ?? [],
  );
  expect(ranProps.length).toBeGreaterThan(0);
  expect(ranProps.every((prop) => prop === 'opacity' || prop === 'translate')).toBe(true);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden({ timeout: 5000 });

  // Reduced motion disables slot transitions while preserving copy state and focus
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await cardTrigger.click();
  await expect(dialog).toBeVisible({ timeout: 10000 });
  await expect(copyBtn).toBeVisible({ timeout: 10000 });

  const beforeReduced = await readSlots();
  expect(beforeReduced).toHaveLength(2);
  for (const slot of beforeReduced) {
    expect(slot.tp).toBe('none');
  }

  await copyBtn.evaluate((btn) => {
    const wrapper = btn.querySelector('span[aria-hidden="true"].grid');
    const ran: string[] = [];
    (btn as HTMLElement & { __reducedSlotRuns?: string[] }).__reducedSlotRuns = ran;
    for (const slot of Array.from(wrapper?.children ?? [])) {
      slot.addEventListener('transitionrun', (event) => {
        ran.push((event as TransitionEvent).propertyName);
      });
    }
  });

  await copyBtn.focus();
  await expect(copyBtn).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(copyBtn).toHaveAttribute('aria-label', /Link copied/i);
  await expect(copyBtn).toBeFocused();
  const reducedRuns = await copyBtn.evaluate(
    (btn) => (btn as HTMLElement & { __reducedSlotRuns?: string[] }).__reducedSlotRuns ?? [],
  );
  expect(reducedRuns).toEqual([]);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden({ timeout: 5000 });
});
