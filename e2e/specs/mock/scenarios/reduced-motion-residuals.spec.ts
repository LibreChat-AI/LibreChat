import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Locator, Route } from '@playwright/test';
import {
  seedMessages,
  seedConversations,
  deleteConversations,
  deleteMessagesByConversation,
} from '../db';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, getAccessToken, requestJson } from '../helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { openAppearanceSettings } from './ui-scale.helpers';
import { getE2EUser } from '../../../setup/user';

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const RESIZE_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const NO_PARENT = '00000000-0000-0000-0000-000000000000';

const ENROLLED_USER = {
  id: 'user-rm-2fa',
  _id: 'user-rm-2fa',
  name: 'Reduced Motion 2FA User',
  username: 'rm2fa',
  email: 'rm2fa@example.com',
  provider: 'local',
  role: 'USER',
  emailVerified: true,
  twoFactorEnabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const CHANNEL_MANIFEST = {
  display_information: { name: 'Support Agent' },
  features: {
    bot_user: { display_name: 'support_agent' },
    agent_view: { agent_description: 'Answers support questions in Slack.' },
    app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
  },
  oauth_config: { scopes: { bot: ['app_mentions:read', 'chat:write'] } },
  settings: {
    socket_mode_enabled: false,
    event_subscriptions: { bot_events: ['app_mention'] },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    token_rotation_enabled: false,
  },
};

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function readSwitchThumbPosition(control: Locator) {
  return control.evaluate((node: HTMLElement) => {
    const track = node.getBoundingClientRect();
    const thumb = (node.firstElementChild as HTMLElement).getBoundingClientRect();
    return {
      state: node.getAttribute('data-state'),
      fromLeft: Math.round(thumb.left - track.left),
      fromRight: Math.round(track.right - thumb.right),
    };
  });
}

test.describe('reduced motion residuals', () => {
  test.describe.configure({ timeout: 90_000 });

  test('Switch disables track and thumb transitions under reduced motion while preserving LTR/RTL and keyboard toggles @scenario:switch-honors-reduced-motion-and-rtl', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await openAppearanceSettings(page);

    const control = page.getByRole('switch').first();
    await expect(control).toBeVisible();

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const normal = await control.evaluate((el) => {
      const root = getComputedStyle(el);
      const thumb = getComputedStyle(el.firstElementChild as HTMLElement);
      return {
        rootDur: root.transitionDuration,
        thumbProp: thumb.transitionProperty,
        thumbDur: thumb.transitionDuration,
      };
    });
    expect(normal.rootDur).toBe('0.15s');
    expect(normal.thumbProp).toContain('transform');
    expect(normal.thumbDur).toBe('0.15s');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await control.evaluate((el) => {
      const root = getComputedStyle(el);
      const thumb = getComputedStyle(el.firstElementChild as HTMLElement);
      return {
        rootProp: root.transitionProperty,
        thumbProp: thumb.transitionProperty,
      };
    });
    expect(reduced.rootProp).toBe('none');
    expect(reduced.thumbProp).toBe('none');

    const initialState = await control.getAttribute('data-state');
    await control.click();
    const afterClickAnims = await control.evaluate((el) => {
      const thumb = el.firstElementChild;
      return document
        .getAnimations()
        .filter((anim) => anim.effect?.target === el || anim.effect?.target === thumb).length;
    });
    expect(afterClickAnims).toBe(0);
    expect(await control.getAttribute('data-state')).not.toBe(initialState);

    /** Keyboard Space toggles instantaneously too and preserves RTL thumb travel. */
    await control.focus();
    await page.keyboard.press('Space');
    const afterSpaceAnims = await control.evaluate((el) => {
      const thumb = el.firstElementChild;
      return document
        .getAnimations()
        .filter((anim) => anim.effect?.target === el || anim.effect?.target === thumb).length;
    });
    expect(afterSpaceAnims).toBe(0);
    expect(await control.getAttribute('data-state')).toBe(initialState);

    await control.evaluate((el) => el.parentElement?.setAttribute('dir', 'rtl'));
    const first = await readSwitchThumbPosition(control);
    await control.click();
    const second = await readSwitchThumbPosition(control);
    await control.click();
    await control.evaluate((el) => el.parentElement?.removeAttribute('dir'));
    const checked = first.state === 'checked' ? first : second;
    const unchecked = first.state === 'checked' ? second : first;
    expect(unchecked.fromRight).toBeLessThanOrEqual(unchecked.fromLeft);
    expect(checked.fromLeft).toBeLessThan(checked.fromRight);

    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const darkReduced = await control.evaluate((el) => ({
      rootProp: getComputedStyle(el).transitionProperty,
      thumbProp: getComputedStyle(el.firstElementChild as HTMLElement).transitionProperty,
    }));
    expect(darkReduced.rootProp).toBe('none');
    expect(darkReduced.thumbProp).toBe('none');
  });

  test.describe('unauthenticated 2FA OTP', () => {
    /** The PWA service worker serves API GETs itself, which would bypass `page.route`. */
    test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

    test('InputOTP keeps a steady visible caret and avoids transition-all under reduced motion @scenario:input-otp-caret-and-slots-honor-reduced-motion', async ({
      page,
    }) => {
      await page.route('**/api/auth/login', (route) =>
        json(route, { twoFAPending: true, tempToken: 'rm-temp-token' }),
      );

      await page.goto('/login', { timeout: 15_000 });
      await page.getByRole('textbox', { name: 'Email' }).fill(ENROLLED_USER.email);
      await page.getByLabel('Password').fill('password');
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page).toHaveURL(/\/login\/2fa\?tempToken=rm-temp-token$/);

      const otpInput = page.locator('input[data-input-otp="true"]');
      await expect(otpInput).toBeVisible({ timeout: 15_000 });
      await otpInput.focus();

      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const normal = await page.evaluate(() => {
        const caret = document.querySelector('.animate-caret-blink') as HTMLElement | null;
        const slot = caret?.closest('.h-14.w-12') as HTMLElement | null;
        return {
          caretAnimName: caret ? getComputedStyle(caret).animationName : null,
          caretAnimDur: caret ? getComputedStyle(caret).animationDuration : null,
          slotProp: slot ? getComputedStyle(slot).transitionProperty : null,
        };
      });
      expect(normal.caretAnimName).toBe('caret-blink');
      expect(normal.caretAnimDur).toBe('1s');
      expect(normal.slotProp).not.toBe('all');
      expect(normal.slotProp).toContain('box-shadow');

      await page.emulateMedia({ reducedMotion: 'reduce' });
      const reduced = await page.evaluate(() => {
        const caret = document.querySelector('.animate-caret-blink') as HTMLElement | null;
        const slot = caret?.closest('.h-14.w-12') as HTMLElement | null;
        const animations = document.getAnimations();
        const runningCaretAnims = caret
          ? animations.filter((anim) => anim.effect?.target === caret).length
          : -1;
        const runningSlotAnims = slot
          ? animations.filter((anim) => anim.effect?.target === slot).length
          : -1;
        return {
          caretVisible: Boolean(caret && caret.getBoundingClientRect().height > 0),
          caretAnimName: caret ? getComputedStyle(caret).animationName : null,
          caretOpacity: caret ? getComputedStyle(caret).opacity : null,
          runningCaretAnims,
          slotProp: slot ? getComputedStyle(slot).transitionProperty : null,
          runningSlotAnims,
        };
      });
      expect(reduced.caretVisible).toBe(true);
      expect(reduced.caretAnimName).toBe('none');
      expect(reduced.caretOpacity).toBe('1');
      expect(reduced.runningCaretAnims).toBe(0);
      expect(reduced.slotProp).toBe('none');
      expect(reduced.runningSlotAnims).toBe(0);

      await otpInput.fill('123456');
      await expect(otpInput).toHaveValue('123456');
    });
  });

  test('PixelCard draws static image-generation progress with zero rAF loop under reduced motion and reacts to live preference changes @scenario:pixel-card-halts-raf-under-reduced-motion', async ({
    page,
  }) => {
    const conversationId = randomUUID();
    const userMessageId = randomUUID();
    const assistantMessageId = randomUUID();

    await seedConversations(getE2EUser().email, [
      { conversationId, title: 'PixelCard reduced motion', updatedAt: new Date() },
    ]);
    await seedMessages(getE2EUser().email, conversationId, [
      {
        messageId: userMessageId,
        parentMessageId: NO_PARENT,
        isCreatedByUser: true,
        sender: 'User',
        text: 'Generate an artwork preview.',
      },
      {
        messageId: assistantMessageId,
        parentMessageId: userMessageId,
        isCreatedByUser: false,
        sender: 'Assistant',
        text: '',
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: `img-${conversationId.slice(0, 8)}`,
              name: 'image_gen_oai',
              args: '{"size":"512x512"}',
              progress: 0.55,
            },
          },
        ],
      },
    ]);

    await page.addInitScript(() => {
      const counts = new WeakMap<HTMLCanvasElement, number>();
      (
        window as unknown as { __pixelClearRectCounts?: WeakMap<HTMLCanvasElement, number> }
      ).__pixelClearRectCounts = counts;
      const originalClearRect = CanvasRenderingContext2D.prototype.clearRect;
      CanvasRenderingContext2D.prototype.clearRect = function (...args) {
        counts.set(this.canvas, (counts.get(this.canvas) ?? 0) + 1);
        return originalClearRect.apply(this, args);
      };
    });

    const readCanvasClearCount = (canvas: Locator) =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const counts = (
          window as unknown as { __pixelClearRectCounts?: WeakMap<HTMLCanvasElement, number> }
        ).__pixelClearRectCounts;
        return counts?.get(el) ?? 0;
      });

    const readPaintedPixels = (canvas: Locator) =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const ctx = el.getContext('2d');
        if (!ctx || el.width === 0 || el.height === 0) {
          return 0;
        }
        const data = ctx.getImageData(0, 0, el.width, el.height).data;
        let painted = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 0) {
            painted++;
          }
        }
        return painted;
      });

    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`/c/${conversationId}`, { timeout: 15_000 });

      const message = page.locator(`[id="${assistantMessageId}"]`);
      const canvas = message.locator('canvas').first();
      await expect(canvas).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => readPaintedPixels(canvas)).toBeGreaterThan(0);

      const wrapperTransition = await canvas.evaluate((el) => {
        const wrapper = el.parentElement as HTMLElement;
        return getComputedStyle(wrapper).transitionProperty;
      });
      expect(wrapperTransition).toBe('none');

      /** Measure PixelCard canvas repaints over 300ms under reduced motion: must stay at zero. */
      await page.waitForTimeout(100);
      const beforeReduced = await readCanvasClearCount(canvas);
      expect(beforeReduced).toBeGreaterThanOrEqual(1);
      await page.waitForTimeout(300);
      const afterReduced = await readCanvasClearCount(canvas);
      expect(afterReduced - beforeReduced).toBe(0);

      /** Switching to normal motion resumes live animation; switching back halts the loop again. */
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.waitForTimeout(350);
      const afterNormal = await readCanvasClearCount(canvas);
      expect(afterNormal - afterReduced).toBeGreaterThanOrEqual(3);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.waitForTimeout(100);
      const beforeSecondReduced = await readCanvasClearCount(canvas);
      await page.waitForTimeout(300);
      const afterSecondReduced = await readCanvasClearCount(canvas);
      expect(afterSecondReduced - beforeSecondReduced).toBe(0);
      expect(await readPaintedPixels(canvas)).toBeGreaterThan(0);
    } finally {
      await deleteMessagesByConversation([conversationId]);
      await deleteConversations([conversationId]);
    }
  });

  test.describe('channels setup and choice cards', () => {
    test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

    test('ChannelSetup progress bar uses transform scaleX and ChoiceCards uses 0.95 ease-out with reduced-motion guards @scenario:channel-setup-and-choice-cards-compositor-motion', async ({
      page,
    }) => {
      await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
      const token = await getAccessToken(page);
      const me = await requestJson<{ id?: string; _id?: string }>(page, {
        path: '/api/user',
        token,
      });
      const userId = (me.id ?? me._id) as string;
      const name = uniqueAgentName('RM Channels agent');
      const agent = await requestJson<{ id: string }>(page, {
        path: '/api/agents',
        token,
        method: 'POST',
        body: {
          name,
          description: 'Reduced motion channels test agent',
          instructions: 'Help.',
          provider: MOCK_ENDPOINTS[0].label,
          model: MOCK_ENDPOINTS[0].model,
          model_parameters: {},
        },
      });

      const channels = [
        {
          channelId: 'chan_pending',
          agentId: agent.id,
          createdBy: userId,
          type: 'slack',
          status: 'pending_install',
          credentialMode: 'shared',
          revision: 'rev_1',
        },
        {
          channelId: 'chan_active',
          agentId: agent.id,
          createdBy: userId,
          type: 'slack',
          status: 'active',
          credentialMode: 'per_user',
          revision: 'rev_2',
          slack: { teamId: 'T01', appId: 'A01', botUserId: 'U01', appIdVerified: true },
        },
      ];

      await page.route(
        (url) => url.pathname === '/api/endpoints',
        async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          body.agents = { ...(body.agents ?? {}), channels: { enabled: true } };
          await route.fulfill({ response, json: body });
        },
      );
      await page.route(
        (url) => url.pathname === '/api/channels/workspaces',
        (route) => route.fulfill({ json: { configured: false, canManage: false, workspaces: [] } }),
      );
      const prefix = `/api/agents/${agent.id}/channels`;
      await page.route(
        (url) => url.pathname.startsWith(prefix),
        async (route) => {
          const request = route.request();
          const rest = new URL(request.url()).pathname
            .slice(prefix.length)
            .split('/')
            .filter(Boolean);
          if (request.method() === 'GET' && rest.length === 0) {
            return route.fulfill({ json: channels });
          }
          if (request.method() === 'GET' && rest[1] === 'manifest') {
            return route.fulfill({ json: CHANNEL_MANIFEST });
          }
          if (request.method() === 'PATCH') {
            const body = request.postDataJSON() as Record<string, unknown>;
            const target = channels.find((c) => c.channelId === rest[0]) ?? channels[1];
            Object.assign(target, body, { revision: 'rev_disabled' });
            return route.fulfill({ json: target });
          }
          return route.fulfill({ json: channels[0] });
        },
      );

      try {
        await page.reload();
        const form = await openAgentBuilder(page, { navigate: false });
        await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
        await page.getByRole('option', { name, exact: true }).click();
        const section = form
          .locator('section')
          .filter({ has: page.getByRole('heading', { name: 'Channels', exact: true }) });
        await expect(section).toBeVisible({ timeout: 10_000 });

        const pendingRow = section.locator('li').first();
        await pendingRow.hover();
        await pendingRow.getByRole('button', { name: 'Setup', exact: true }).click();

        const setupDialog = page.getByRole('dialog', { name: 'Connect to Slack', exact: true });
        await expect(setupDialog).toBeVisible();

        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const step1 = await setupDialog.evaluate((el) => {
          const bar = el.querySelector('[role="progressbar"]');
          const fill = bar?.firstElementChild as HTMLElement;
          const cs = getComputedStyle(fill);
          const chevSvg = el.querySelector('button[aria-expanded] svg') as SVGElement | null;
          return {
            inlineWidth: fill.style.width,
            inlineTransform: fill.style.transform,
            transitionProp: cs.transitionProperty,
            transitionDur: cs.transitionDuration,
            transitionTiming: cs.transitionTimingFunction,
            originX: parseFloat(cs.transformOrigin.split(' ')[0]),
            width: fill.getBoundingClientRect().width,
            chevProp: chevSvg ? getComputedStyle(chevSvg).transitionProperty : null,
          };
        });
        expect(step1.inlineWidth).toBe('');
        expect(step1.inlineTransform).toBe('scaleX(0)');
        expect(step1.transitionProp).toContain('transform');
        expect(step1.transitionProp).not.toBe('all');
        expect(step1.transitionDur).toBe('0.25s');
        expect(step1.transitionTiming).toBe(RESIZE_EASE);
        expect(step1.originX).toBe(0);

        await setupDialog.getByRole('button', { name: 'Continue', exact: true }).click();
        await expect(setupDialog.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
        const step2Transform = await setupDialog.evaluate((el) => {
          const fill = el.querySelector('[role="progressbar"]')?.firstElementChild as HTMLElement;
          return fill.style.transform;
        });
        expect(step2Transform).toBe('scaleX(0.5)');

        /** RTL mirrors the scaleX origin to the right edge so progress grows inline-start to inline-end. */
        const rtlOriginX = await setupDialog.evaluate((el) => {
          const bar = el.querySelector('[role="progressbar"]') as HTMLElement;
          const fill = bar.firstElementChild as HTMLElement;
          bar.setAttribute('dir', 'rtl');
          const origin = parseFloat(getComputedStyle(fill).transformOrigin.split(' ')[0]);
          const barWidth = bar.getBoundingClientRect().width;
          bar.removeAttribute('dir');
          return { origin, barWidth };
        });
        expect(Math.abs(rtlOriginX.origin - rtlOriginX.barWidth)).toBeLessThanOrEqual(1);

        await page.emulateMedia({ reducedMotion: 'reduce' });
        await setupDialog.getByRole('button', { name: 'Back', exact: true }).click();
        const manifestToggle = setupDialog.getByRole('button', {
          name: 'Link not working? Paste the manifest manually',
        });
        await manifestToggle.click();
        const reducedSetup = await setupDialog.evaluate((el) => {
          const fill = el.querySelector('[role="progressbar"]')?.firstElementChild as HTMLElement;
          const chevSvg = el.querySelector('button[aria-expanded] svg') as SVGElement | null;
          const animations = document.getAnimations();
          return {
            barProp: getComputedStyle(fill).transitionProperty,
            barAnims: animations.filter((anim) => anim.effect?.target === fill).length,
            chevProp: chevSvg ? getComputedStyle(chevSvg).transitionProperty : null,
            chevAnims: chevSvg
              ? animations.filter((anim) => anim.effect?.target === chevSvg).length
              : -1,
          };
        });
        expect(reducedSetup.barProp).toBe('none');
        expect(reducedSetup.barAnims).toBe(0);
        expect(reducedSetup.chevProp).toBe('none');
        expect(reducedSetup.chevAnims).toBe(0);

        await manifestToggle.click();
        await setupDialog.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(setupDialog).not.toBeVisible();

        /** ChoiceCards pick badge uses crisp ease-out in normal motion and disables animation under reduced motion. */
        const activeRow = section.locator('li').nth(1);
        await activeRow.hover();
        await activeRow.getByRole('button', { name: 'Manage connection' }).click();
        const manageDialog = page.getByRole('dialog', { name: 'Manage connection', exact: true });
        await expect(manageDialog).toBeVisible();
        await manageDialog.getByRole('button', { name: 'Change identity mode' }).click();
        const confirm = page.getByRole('alertdialog', {
          name: 'Disable to change who can use it?',
          exact: true,
        });
        await confirm.getByRole('button', { name: 'Disable and change' }).click();

        const badge = manageDialog.locator('.choice-badge').first();
        await expect(badge).toBeVisible();

        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const badgeNormal = await badge.evaluate((el) => {
          const cs = getComputedStyle(el);
          return {
            name: cs.animationName,
            dur: cs.animationDuration,
            timing: cs.animationTimingFunction,
          };
        });
        expect(badgeNormal.name).toBe('choice-in');
        expect(badgeNormal.dur).toBe('0.18s');
        expect(badgeNormal.timing).toBe(EASE_OUT);

        await page.emulateMedia({ reducedMotion: 'reduce' });
        const badgeReduced = await badge.evaluate((el) => getComputedStyle(el).animationName);
        expect(badgeReduced).toBe('none');
      } finally {
        await cleanupAgent(page, agent.id);
      }
    });
  });

  test('Local mobile and utility keyframes honor reduced motion and dead badge rules are removed @scenario:local-keyframes-and-dead-badge-css-honor-reduced-motion', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });

    const probe = async (mode: 'no-preference' | 'reduce') => {
      await page.emulateMedia({ reducedMotion: mode });
      return page.evaluate(() => {
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none;';
        host.innerHTML = `
          <p><small id="rm-p-small">hint</small></p>
          <span id="rm-slow-pulse" class="slow-pulse"></span>
          <span id="rm-shake" class="shake"></span>
          <span id="rm-rotate" class="rotate"></span>
          <div id="rm-nav" class="nav"></div>
          <div id="rm-fade-in" class="fade-in motion-reduce:animate-none"></div>
          <div id="rm-animate-fadeIn" class="animate-fadeIn"></div>
          <div id="rm-animate-gradient-x" class="animate-gradient-x"></div>
          <div id="rm-ghost-badge" class="ghost-badge"></div>
          <div id="rm-badge-icon" class="badge-icon"></div>
          <div id="rm-ios-wiggle" class="ios-wiggle"></div>
          <div id="rm-rotate-adjust" class="rotate-adjust-and-back"></div>
        `;
        document.body.appendChild(host);
        const read = (id: string) => {
          const cs = getComputedStyle(document.getElementById(id) as HTMLElement);
          return {
            animName: cs.animationName,
            animDur: cs.animationDuration,
            animTiming: cs.animationTimingFunction,
            transProp: cs.transitionProperty,
            transDur: cs.transitionDuration,
            transTiming: cs.transitionTimingFunction,
            opacity: cs.opacity,
          };
        };
        const out = {
          pSmall: read('rm-p-small'),
          slowPulse: read('rm-slow-pulse'),
          shake: read('rm-shake'),
          rotate: read('rm-rotate'),
          nav: read('rm-nav'),
          fadeIn: read('rm-fade-in'),
          animateFadeIn: read('rm-animate-fadeIn'),
          animateGradientX: read('rm-animate-gradient-x'),
          ghostBadge: read('rm-ghost-badge'),
          badgeIcon: read('rm-badge-icon'),
          iosWiggle: read('rm-ios-wiggle'),
          rotateAdjust: read('rm-rotate-adjust'),
        };
        host.remove();
        return out;
      });
    };

    const normal = await probe('no-preference');
    const reduced = await probe('reduce');

    /** Obsolete global p > small 3s fadein and dead badge/wrench CSS rules are gone. */
    expect(normal.pSmall.animName).toBe('none');
    expect(normal.pSmall.opacity).toBe('1');
    expect(normal.ghostBadge.transDur).toBe('0s');
    expect(normal.badgeIcon.transDur).toBe('0s');
    expect(normal.iosWiggle.animName).toBe('none');
    expect(normal.rotateAdjust.animName).toBe('none');

    /** Live local and utility keyframes keep crisp normal-motion timing and stop under reduced motion. */
    expect(normal.fadeIn.animName).toBe('fadeInWithOutTranslate');
    expect(normal.fadeIn.animDur).toBe('0.2s');
    expect(normal.fadeIn.animTiming).toBe(EASE_OUT);
    expect(reduced.fadeIn.animName).toBe('none');

    expect(normal.animateFadeIn.animName).toBe('fadeIn');
    expect(normal.animateFadeIn.animDur).toBe('0.2s');
    expect(normal.animateFadeIn.animTiming).toBe(EASE_OUT);
    expect(reduced.animateFadeIn.animName).toBe('none');

    expect(normal.animateGradientX.animName).toBe('gradient-x');
    expect(reduced.animateGradientX.animName).toBe('none');

    expect(normal.slowPulse.animName).toBe('slowPulse');
    expect(reduced.slowPulse.animName).toBe('none');
    expect(normal.shake.animName).toBe('shake');
    expect(reduced.shake.animName).toBe('none');
    expect(normal.rotate.animName).toBe('tuning');
    expect(reduced.rotate.animName).toBe('none');

    /** Under mobile breakpoint (<= 767px), .nav transitions only opacity and disables under reduced motion. */
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileNormal = await probe('no-preference');
    const mobileReduced = await probe('reduce');
    expect(mobileNormal.nav.transProp).toBe('opacity');
    expect(mobileNormal.nav.transDur).toBe('0.15s');
    expect(mobileNormal.nav.transTiming).toBe(EASE_OUT);
    expect(mobileReduced.nav.transProp).toBe('none');
    expect(mobileReduced.nav.transDur).toBe('0s');
  });
});
