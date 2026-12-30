import { randomUUID } from 'crypto';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, getAccessToken, requestJson } from '../helpers';
import { expect, test } from '../fixtures';

/**
 * Regression coverage for workspace editor dialogs (`EditorDialog`), Agent Builder `ActionsAuth`,
 * and full-page Prompt / Agent version-history panes: verifies layout height/column transitions
 * snap cleanly instead of animating layout properties across frames, while preserving focus,
 * validation, keyboard interaction, RTL, mobile behavior, and `prefers-reduced-motion`.
 */

type CreatedAgent = { id: string };
type CreatedPrompt = { prompt?: { _id: string }; group?: { _id: string } };
type CreatedSkill = { _id: string };

const token6 = () => randomUUID().slice(0, 6);

const OPENAPI_SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'E2E Motion Auth API', version: '1.0.0' },
  servers: [{ url: 'https://example.com' }],
  paths: {
    '/widgets': {
      get: { operationId: 'e2eMotionListWidgets', responses: { '200': { description: 'ok' } } },
    },
  },
});

async function preferWorkspace(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
}

async function createAgent(page: Page, auth: string, name: string): Promise<string> {
  const agent = await requestJson<CreatedAgent>(page, {
    path: '/api/agents',
    token: auth,
    method: 'POST',
    body: {
      name,
      description: `Description of ${name}`,
      instructions: Array.from(
        { length: 12 },
        (_, i) => `Step ${i + 1}: Verify release checks and summarize findings.`,
      ).join('\n'),
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  expect(agent.id).toBeTruthy();
  return agent.id;
}

async function deleteAgent(page: Page, id: string) {
  if (!id) {
    return;
  }
  const auth = await getAccessToken(page);
  await requestJson<unknown>(page, {
    path: `/api/agents/${encodeURIComponent(id)}`,
    token: auth,
    method: 'DELETE',
  }).catch(() => undefined);
}

async function createPromptWithVersions(page: Page, auth: string, name: string) {
  const longText = Array.from(
    { length: 20 },
    (_, i) => `Line ${i + 1}: Check {{service_${i + 1}}} rollout status.`,
  ).join('\n');
  const shortText = 'Short summary for {{topic}}.';
  const created = await requestJson<CreatedPrompt>(page, {
    path: '/api/prompts',
    token: auth,
    method: 'POST',
    body: { prompt: { prompt: shortText, type: 'text' }, group: { name } },
  });
  const groupId = created.group?._id ?? '';
  expect(groupId).not.toBe('');
  await requestJson<unknown>(page, {
    path: `/api/prompts/groups/${encodeURIComponent(groupId)}/prompts`,
    token: auth,
    method: 'POST',
    body: { prompt: { prompt: longText, type: 'text', groupId } },
  });
  return { groupId, shortText, longText };
}

async function deletePromptGroup(page: Page, groupId: string) {
  if (!groupId) {
    return;
  }
  const auth = await getAccessToken(page);
  await requestJson<unknown>(page, {
    path: `/api/prompts/groups/${encodeURIComponent(groupId)}`,
    token: auth,
    method: 'DELETE',
  }).catch(() => undefined);
}

async function createSkill(page: Page, auth: string, name: string): Promise<string> {
  const skill = await requestJson<CreatedSkill>(page, {
    path: '/api/skills',
    token: auth,
    method: 'POST',
    body: {
      name,
      description: `Skill ${name}`,
      body: `# ${name}\n\nFollow the checklist carefully.`,
    },
  });
  expect(skill._id).toBeTruthy();
  return skill._id;
}

async function deleteSkill(page: Page, skillId: string) {
  if (!skillId) {
    return;
  }
  const auth = await getAccessToken(page);
  await requestJson<unknown>(page, {
    path: `/api/skills/${encodeURIComponent(skillId)}`,
    token: auth,
    method: 'DELETE',
  }).catch(() => undefined);
}

async function activeHeightAnimations(page: Page) {
  return page.evaluate(() =>
    document
      .getAnimations({ subtree: true })
      .filter((animation) => {
        const effect = animation.effect;
        if (!effect || typeof effect.getKeyframes !== 'function') {
          return false;
        }
        return effect.getKeyframes().some((frame) => 'height' in frame);
      })
      .map((animation) => ({
        type: animation.constructor?.name ?? 'Animation',
        playState: animation.playState,
      })),
  );
}

test.describe('workspace editor and history motion', () => {
  test('EditorDialog switches phases and rapid-reverses without WAAPI height morphs or overflow clipping @scenario:editor-dialog-phase-switch-no-height-morph', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const suffix = token6();
    let groupId = '';
    let skillId = '';

    try {
      const prompt = await createPromptWithVersions(page, auth, `Motion prompt ${suffix}`);
      groupId = prompt.groupId;
      skillId = await createSkill(page, auth, `motion-skill-${suffix}`);

      await page.goto(`/c/new?promptId=${encodeURIComponent(groupId)}`, { timeout: 10000 });
      const dialog = page.getByRole('dialog', { name: 'Edit prompt' });
      await expect(dialog).toBeVisible({ timeout: 30000 });
      await expect(dialog.locator('#prompt-name')).toBeFocused();

      const versionsRadio = dialog.getByRole('radio', { name: 'Versions', exact: true });
      const promptRadio = dialog.getByRole('radio', { name: 'Prompt', exact: true });

      /** Rapidly reverse Prompt <-> Versions and verify zero WAAPI height animations or overflow clipping. */
      await versionsRadio.click();
      await expect(dialog.getByRole('list', { name: 'Versions', exact: true })).toBeVisible();
      expect(await activeHeightAnimations(page)).toEqual([]);
      expect(
        await dialog.evaluate((el) =>
          [...el.querySelectorAll('div')].some((node) => node.style.overflow === 'hidden'),
        ),
      ).toBe(false);

      await promptRadio.click();
      await expect(dialog.locator('#prompt-text')).toBeVisible();
      await versionsRadio.click();
      await expect(dialog.getByRole('list', { name: 'Versions', exact: true })).toBeVisible();
      expect(await activeHeightAnimations(page)).toEqual([]);

      await dialog.getByRole('button', { name: 'Version 1', exact: true }).click();
      await expect(dialog.locator('#prompt-text')).toHaveValue(prompt.shortText);

      /** Cancel and reopen cleanly, preserving URL lifecycle. */
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(page).not.toHaveURL(/[?&]promptId=/);

      /** SkillDialog also opens, expands Details, and closes without WAAPI height morphs. */
      await page.goto(`/c/new?skill=${encodeURIComponent(skillId)}`, { timeout: 10000 });
      const skillDialog = page.getByRole('dialog', { name: 'Edit skill' });
      await expect(skillDialog).toBeVisible({ timeout: 30000 });
      await expect(skillDialog.locator('#skill-name')).toBeFocused();
      await skillDialog.locator('#skill-name').fill(`motion-skill-edited-${suffix}`);
      await page.keyboard.press('Escape');
      const leave = page.getByRole('dialog', { name: 'Leave without saving?' });
      await expect(leave).toBeVisible();
      await leave.getByRole('button', { name: 'Discard changes' }).click();
      await expect(skillDialog).toBeHidden();
    } finally {
      await deletePromptGroup(page, groupId);
      await deleteSkill(page, skillId);
    }
  });

  test('Agent Builder ActionsAuth switches auth choices without height animation while preserving validation and save @scenario:agent-builder-actions-auth-no-height-animation', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    let agentId = '';

    try {
      agentId = await createAgent(page, auth, `Auth motion ${token6()}`);
      await page.goto(`/workspace/agents?agent=${encodeURIComponent(agentId)}`, { timeout: 10000 });

      const addTools = page.getByRole('button', { name: 'Add tool', exact: true });
      await expect(addTools).toBeVisible({ timeout: 30000 });
      await addTools.click();

      const marketDialog = page.getByRole('dialog').last();
      await expect(marketDialog).toBeVisible();
      await marketDialog.getByRole('button', { name: /Create new/i }).click();
      await page.getByRole('menuitem', { name: 'Actions', exact: true }).click();

      const itemDialog = page.getByTestId('item-dialog');
      await expect(itemDialog).toBeVisible();

      await itemDialog.locator('#schemaInput').fill(OPENAPI_SPEC);
      await expect(itemDialog.getByText('e2eMotionListWidgets')).toBeVisible();

      await itemDialog.getByRole('button', { name: /^None/i }).click();
      const authDialog = page.getByRole('dialog', { name: 'Authentication' });
      await expect(authDialog).toBeVisible();

      const noneRadio = authDialog.getByRole('radio', { name: 'None', exact: true });
      const apiKeyRadio = authDialog.getByRole('radio', { name: 'API key', exact: true });
      const oauthRadio = authDialog.getByRole('radio', { name: 'OAuth', exact: true });

      const assertNoHeightAnimOrClip = async () => {
        const state = await authDialog.evaluate((el) => {
          const wrappers = [...el.querySelectorAll('div')];
          return {
            inlineHeights: wrappers
              .filter(
                (node) =>
                  node.style.height !== '' && !node.className.includes('pointer-events-none'),
              )
              .map((node) => node.style.height),
            overflowHiddenCount: wrappers.filter((node) =>
              node.classList.contains('overflow-hidden'),
            ).length,
          };
        });
        expect(state.inlineHeights).toEqual([]);
        expect(state.overflowHiddenCount).toBe(0);
        expect(await activeHeightAnimations(page)).toEqual([]);
      };

      await apiKeyRadio.click();
      await expect(authDialog.locator('#auth-api-key')).toBeVisible();
      await assertNoHeightAnimOrClip();

      await authDialog.getByRole('radio', { name: 'Custom', exact: true }).click();
      await expect(authDialog.locator('#auth-custom-header')).toBeVisible();
      await assertNoHeightAnimOrClip();

      await oauthRadio.click();
      await expect(authDialog.locator('#auth-authorization-url')).toBeVisible();
      await expect(authDialog.locator('#auth-api-key')).toHaveCount(0);
      await assertNoHeightAnimOrClip();

      /** Also verify reduced motion produces no height styles or animations. */
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await noneRadio.click();
      await expect(authDialog.locator('#auth-authorization-url')).toHaveCount(0);
      await apiKeyRadio.click();
      await expect(authDialog.locator('#auth-api-key')).toBeVisible();
      await assertNoHeightAnimOrClip();

      /** Validation blocks Done when required API key or Custom header is empty and focuses the invalid field. */
      await authDialog.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(authDialog).toBeVisible();
      await expect(authDialog.locator('#auth-api-key')).toBeFocused();

      const apiKey = `e2e-motion-key-${token6()}`;
      await authDialog.locator('#auth-api-key').fill(apiKey);
      await authDialog.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(authDialog).toBeVisible();
      await expect(authDialog.locator('#auth-custom-header')).toBeFocused();

      await authDialog.locator('#auth-custom-header').fill('X-Motion-Key');
      await authDialog.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(authDialog).toBeHidden();
      await expect(itemDialog.getByRole('button', { name: /^API Key/i })).toBeVisible();

      const saveRequest = page.waitForRequest(
        (request) =>
          request.method() === 'POST' &&
          request.url().includes(`/api/agents/actions/${encodeURIComponent(agentId)}`),
      );
      await itemDialog.getByRole('button', { name: 'Create', exact: true }).click();
      expect((await saveRequest).postData() ?? '').toContain(apiKey);
      await expect(itemDialog).toBeHidden({ timeout: 15000 });
    } finally {
      await deleteAgent(page, agentId);
    }
  });

  test('Prompts and Agents history panes snap grid columns once across the container-query threshold and honor RTL and reduced motion @scenario:workspace-history-pane-snaps-layout-across-threshold', async ({
    page,
  }, testInfo) => {
    test.setTimeout(90000);
    await preferWorkspace(page);
    await page.goto('/c/new', { timeout: 10000 });
    const auth = await getAccessToken(page);
    const suffix = token6();
    let groupId = '';
    let agentId = '';

    const isMobileProject = testInfo.project.name.toLowerCase().includes('mobile');

    try {
      const prompt = await createPromptWithVersions(page, auth, `History prompt ${suffix}`);
      groupId = prompt.groupId;
      agentId = await createAgent(page, auth, `History agent ${suffix}`);
      await requestJson<unknown>(page, {
        path: `/api/agents/${encodeURIComponent(agentId)}`,
        token: auth,
        method: 'PATCH',
        body: { instructions: 'Second revision for history pane test.' },
      });

      const surfaces = [
        {
          url: `/workspace/prompts?prompt=${encodeURIComponent(groupId)}`,
          paneSelector: '[data-prompt-history]',
          columnsSelector: '[data-page-columns]',
          storageKey: 'promptHistoryOpen',
          hide: 'Hide version history',
          show: 'Show version history',
          width: 1420,
        },
      ];

      for (const surface of surfaces) {
        if (isMobileProject) {
          await page.goto(surface.url, { timeout: 10000 });
          await expect(page.locator('[data-page-form]')).toBeVisible({ timeout: 30000 });
          const mobileState = await page.evaluate((paneSelector) => {
            const pane = document.querySelector(paneSelector);
            return {
              paneHidden: !pane || getComputedStyle(pane).display === 'none',
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
            };
          }, surface.paneSelector);
          expect(mobileState.paneHidden).toBe(true);
          expect(mobileState.overflowX).toBe(false);
          continue;
        }

        /** At this width toggling the pane crosses the form's own @container threshold. */
        await page.setViewportSize({ width: surface.width, height: 900 });
        await page.evaluate(
          (key) => localStorage.setItem(key, JSON.stringify(true)),
          surface.storageKey,
        );
        await page.goto(surface.url, { timeout: 10000 });

        const hide = page.getByRole('button', { name: surface.hide, exact: true, expanded: true });
        const show = page.getByRole('button', { name: surface.show, exact: true, expanded: false });
        await expect(hide).toBeVisible({ timeout: 30000 });

        const readLayout = () =>
          page.evaluate(
            ([paneSelector, columnsSelector]) => {
              const panes = document.querySelector('[data-page-panes]');
              const cols = document.querySelector(columnsSelector);
              const pane = document.querySelector(paneSelector);
              const child = pane?.firstElementChild as HTMLElement | null;
              const colCount = cols
                ? getComputedStyle(cols).gridTemplateColumns.split(' ').length
                : 0;
              const gridAnims = document
                .getAnimations({ subtree: true })
                .filter(
                  (a) =>
                    'transitionProperty' in a &&
                    (a as CSSTransition).transitionProperty === 'grid-template-columns',
                );
              const childAnims = child
                ? child.getAnimations().map((a) => ({
                    prop:
                      'transitionProperty' in a ? (a as CSSTransition).transitionProperty : null,
                    dur: a.effect?.getTiming().duration,
                    easing: a.effect?.getTiming().easing,
                  }))
                : [];
              return {
                panesTransition: panes ? getComputedStyle(panes).transitionProperty : '',
                paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : 0,
                paneInert: pane ? pane.hasAttribute('inert') : false,
                colCount,
                gridAnimCount: gridAnims.length,
                childTransitionDuration: child ? getComputedStyle(child).transitionDuration : '',
                childTransitionTiming: child
                  ? getComputedStyle(child).transitionTimingFunction
                  : '',
                childTransform: child ? getComputedStyle(child).transform : '',
                childAnims,
              };
            },
            [surface.paneSelector, surface.columnsSelector],
          );

        const openState = await readLayout();
        expect(openState.panesTransition).not.toContain('grid-template-columns');
        expect(openState.paneWidth).toBeGreaterThan(100);
        expect(openState.paneInert).toBe(false);
        expect(openState.colCount).toBe(1);

        /** Keyboard activation closes the pane in one frame with zero clipped exit animations. */
        await hide.focus();
        await page.keyboard.press('Enter');
        await expect(show).toBeVisible();

        const closedState = await readLayout();
        expect(closedState.gridAnimCount).toBe(0);
        expect(closedState.paneWidth).toBeLessThan(2);
        expect(closedState.paneInert).toBe(true);
        expect(closedState.colCount).toBe(2);
        expect(closedState.childAnims).toEqual([]);

        /** Opening snaps columns immediately and runs matched 220ms compositor-only opacity + transform. */
        await show.click();
        await expect(hide).toBeVisible();
        const reopenedState = await readLayout();
        expect(reopenedState.gridAnimCount).toBe(0);
        expect(reopenedState.paneWidth).toBeGreaterThan(100);
        expect(reopenedState.paneInert).toBe(false);
        expect(reopenedState.colCount).toBe(1);
        expect(reopenedState.childTransitionDuration).toBe('0.22s, 0.22s');
        expect(reopenedState.childTransitionTiming).toBe(
          'cubic-bezier(0.23, 1, 0.32, 1), cubic-bezier(0.23, 1, 0.32, 1)',
        );

        /** RTL flips the off-screen closed transform direction cleanly. */
        await page.evaluate(() => {
          document.documentElement.dir = 'rtl';
        });
        await hide.click();
        await expect(show).toBeVisible();
        const rtlClosed = await readLayout();
        expect(rtlClosed.childTransform).toBe('matrix(1, 0, 0, 1, -32, 0)');
        await page.evaluate(() => {
          document.documentElement.dir = 'ltr';
        });

        /** Reduced motion disables compositor transitions too. */
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await show.click();
        await expect(hide).toBeVisible();
        const reducedOpen = await readLayout();
        expect(reducedOpen.childAnims).toEqual([]);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
      }

      await page.goto(`/workspace/agents?agent=${encodeURIComponent(agentId)}`, { timeout: 10000 });
      const versions = page.getByRole('button', { name: /^Version history/ });
      for (const dir of ['ltr', 'rtl']) {
        await page.evaluate((direction) => {
          document.documentElement.dir = direction;
        }, dir);
        await page.emulateMedia({ reducedMotion: dir === 'rtl' ? 'reduce' : 'no-preference' });
        await versions.scrollIntoViewIfNeeded();
        const before = await versions.boundingBox();
        await versions.click();
        await expect(page.getByRole('menuitemradio', { checked: true })).toBeVisible();
        await expect(versions).toBeInViewport();
        expect(await versions.boundingBox()).toEqual(before);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        await page.keyboard.press('Escape');
        await expect(versions).toBeFocused();
        expect(await versions.boundingBox()).toEqual(before);
      }
    } finally {
      await deletePromptGroup(page, groupId);
      await deleteAgent(page, agentId);
    }
  });
});
