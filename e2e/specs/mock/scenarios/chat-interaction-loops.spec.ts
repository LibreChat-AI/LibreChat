import { expect, test } from '../fixtures';
import type { Locator, Page, Route } from '@playwright/test';
import en from '../../../../client/src/locales/en/translation.json';
import { NEW_CHAT_PATH, messagesView } from '../helpers';

/**
 * End-to-end browser verification for AP-16 and AP-23 interaction-loop fixes:
 * - Mermaid diagram panning (inline and expanded Artifact panel) with coalesced rAF transforms,
 *   no `transition-all`, pointercancel/re-grab, parallel zoom, keyboard fallback, reset & export.
 * - Trace Timeline brush scrubbing with cached bounds (1 `getBoundingClientRect` on pointerdown),
 *   composite draft overlays, exact committed selection, pointercancel abort restoring prior view,
 *   scale switch, and keyboard navigation.
 * - Dictation Waveform canvas caching computed bar color across frames, refreshing on theme and
 *   UI-scale changes, throttling redraws under `prefers-reduced-motion: reduce`, and cleaning up
 *   synthetic captures on stop/cancel.
 * - Fold rail `useFoldPath` scoping observer attachment to active pointer hover while preserving
 *   full ancestor topology during hover, fresh geometry on re-entry, and static `FoldRail` trees.
 */
test.describe.configure({ timeout: 120_000 });

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const DESKTOP = { viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false };
const unique = (prefix: string) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Part = Record<string, unknown>;

function buildLargeMermaid(): string {
  const lines = ['flowchart TD'];
  for (let g = 0; g < 3; g++) {
    lines.push(`  subgraph Stage_${g}["Pipeline Stage ${g + 1}"]`);
    for (let i = 0; i < 8; i++) {
      const id = `N_${g}_${i}`;
      lines.push(`    ${id}["Service ${g}.${i} Worker"]`);
      if (i > 0) {
        lines.push(`    N_${g}_${i - 1} -->|step ${i}| ${id}`);
      }
    }
    lines.push('  end');
    if (g > 0) {
      lines.push(`  N_${g - 1}_7 ==> N_${g}_0`);
    }
  }
  return lines.join('\n');
}

function buildTraceRecords(conversationId: string) {
  const base = Date.UTC(2026, 10, 1, 12, 0, 0);
  const at = (ms: number) => new Date(base + ms).toISOString();
  const records: Array<Record<string, unknown>> = [];
  for (let turn = 0; turn < 3; turn++) {
    const messageId = `${conversationId}-msg-${turn}`;
    const rootId = `root-${turn}`;
    const offset = turn * 10_000;
    records.push({
      id: rootId,
      traceId: `trace-${turn}`,
      messageId,
      parentId: null,
      kind: 'agent',
      name: `AgentTurn_${turn + 1}`,
      startTime: at(offset),
      endTime: at(offset + 9000),
      status: 'ok',
    });
    for (let step = 0; step < 8; step++) {
      const start = offset + 100 + step * 900;
      records.push({
        id: `gen-${turn}-${step}`,
        traceId: `trace-${turn}`,
        messageId,
        parentId: rootId,
        kind: 'generation',
        name: `model-step-${step}`,
        model: 'mock-model-a',
        startTime: at(start),
        endTime: at(start + 450),
        status: 'ok',
      });
      records.push({
        id: `tool-${turn}-${step}`,
        traceId: `trace-${turn}`,
        messageId,
        parentId: rootId,
        kind: 'tool',
        name: step % 2 === 0 ? 'read_file' : 'run_command',
        startTime: at(start + 460),
        endTime: at(start + 800),
        status: 'ok',
      });
    }
  }
  return records;
}

const makeCall = (
  id: string,
  name: string,
  args: Record<string, string>,
  output: string,
): Part => ({
  type: 'tool_call',
  tool_call: { id, name, args: JSON.stringify(args), output, progress: 1, type: 'tool_call' },
});

function buildFoldMessages(conversationId: string, count = 4) {
  const now = new Date(0).toISOString();
  const messages: Array<Record<string, unknown>> = [];
  let parent = NO_PARENT;
  for (let m = 0; m < count; m++) {
    const userId = `${conversationId}-u-${m}`;
    const asstId = `${conversationId}-a-${m}`;
    messages.push({
      messageId: userId,
      conversationId,
      parentMessageId: parent,
      isCreatedByUser: true,
      sender: 'User',
      text: `Run phase ${m + 1}`,
      createdAt: now,
      updatedAt: now,
    });
    const pfx = `m${m}`;
    messages.push({
      messageId: asstId,
      conversationId,
      parentMessageId: userId,
      isCreatedByUser: false,
      sender: 'Assistant',
      endpoint: 'Mock Provider A',
      model: 'mock-model-a',
      text: '',
      content: [
        makeCall(`${pfx}-1`, 'read_file_mcp_filesystem', { path: `src/f${m}.ts` }, 'ok'),
        makeCall(`${pfx}-2`, 'list_directory_mcp_filesystem', { path: `src/d${m}` }, 'index.ts'),
        {
          type: 'activity_label',
          activity_label: `Read stage ${m + 1}`,
          tool_call_ids: [`${pfx}-1`, `${pfx}-2`],
          status: 'ok',
        },
        makeCall(`${pfx}-3`, 'run_command_mcp_shell', { command: `npm test -- m${m}` }, 'PASS'),
        makeCall(`${pfx}-4`, 'edit_file_mcp_filesystem', { path: `src/f${m}.ts` }, 'edited'),
        {
          type: 'activity_label',
          activity_label: `Verified stage ${m + 1}`,
          tool_call_ids: [`${pfx}-3`, `${pfx}-4`],
          status: 'ok',
        },
        {
          type: 'activity_label',
          activity_label: `Investigated stage ${m + 1}`,
          activity_label_type: 'phase',
          activity_start_index: 0,
          activity_end_index: 5,
          activity_count: 4,
          status: 'ok',
          pending: false,
        },
        { type: 'text', text: `Fold rail stage ${m + 1} done.` },
      ],
      createdAt: now,
      updatedAt: now,
    });
    parent = asstId;
  }
  return messages;
}

async function routeConversation(
  page: Page,
  conversationId: string,
  messages: Array<Record<string, unknown>>,
) {
  const now = new Date(0).toISOString();
  const conversation = {
    conversationId,
    title: 'Interaction loop fixture',
    endpoint: 'Mock Provider A',
    endpointType: 'custom',
    model: 'mock-model-a',
    createdAt: now,
    updatedAt: now,
  };
  const convoIdRe = escapeRe(conversationId);
  await page.route(new RegExp(`/api/convos/${convoIdRe}(?:\\?.*)?$`), (route: Route) =>
    route.fulfill({ json: conversation }),
  );
  await page.route(new RegExp(`/api/messages/${convoIdRe}(?:\\?.*)?$`), (route: Route) =>
    route.fulfill({ json: messages }),
  );
}

test.describe('chat interaction loop performance and behavior', () => {
  test('Mermaid pan avoids transition-all, survives cancel/re-grab, parallel zoom, keyboard, reset, export, and expanded Artifact pan @scenario:mermaid-pan-coalesced-and-interactive', async ({
    page,
  }) => {
    const conversationId = unique('e2e-mermaid-pan');
    const now = new Date(0).toISOString();
    await routeConversation(page, conversationId, [
      {
        messageId: `${conversationId}-a1`,
        conversationId,
        parentMessageId: NO_PARENT,
        isCreatedByUser: false,
        sender: 'Assistant',
        endpoint: 'Mock Provider A',
        model: 'mock-model-a',
        text: '```mermaid\n' + buildLargeMermaid() + '\n```',
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await page.goto(`/c/${conversationId}`, { timeout: 30_000 });
    const messages = messagesView(page);
    const img = messages.getByRole('img', { name: en.com_ui_mermaid_diagram }).first();
    await expect(img).toBeVisible({ timeout: 25_000 });

    /* Outer container uses targeted transition-colors, never transition-all. */
    const outerTransition = await img.evaluate((el) => {
      const outer = el.closest('div.border');
      return outer ? getComputedStyle(outer).transitionProperty : null;
    });
    expect(outerTransition).not.toBe('all');

    const canvas = messages.getByRole('group', { name: en.com_ui_mermaid_diagram }).first();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    const cx = box!.x + box!.width / 2;
    const cy = box!.y + box!.height / 2;

    /* Drag pan inline and verify transform commits with zero permanent will-change at rest. */
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(cx + i * 6, cy + i * 2);
    }
    await page.mouse.up();

    await expect
      .poll(() =>
        img.evaluate((el) => ({
          transform: el.parentElement?.style.transform ?? '',
          willChange: el.parentElement?.style.willChange ?? '',
        })),
      )
      .toEqual({ transform: 'translate(60px, 20px) scale(1)', willChange: '' });

    /* Pointer cancel mid-drag preserves live pan and re-grab continues without jumping back. */
    await canvas.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      el.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 11,
          clientX: x,
          clientY: y,
        }),
      );
      document.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 11,
          clientX: x + 25,
          clientY: y + 10,
        }),
      );
      document.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          pointerId: 11,
          clientX: x + 25,
          clientY: y + 10,
        }),
      );
    });
    await expect
      .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
      .toBe('translate(85px, 30px) scale(1)');

    /* Parallel Ctrl+wheel zoom mid-drag keeps live pan alongside updated zoom. */
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 15, cy + 5);
    await canvas.evaluate((el) => {
      el.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await page.mouse.up();
    await expect
      .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
      .toBe('translate(100px, 35px) scale(1.25)');

    /* Keyboard fallback pans and resets cleanly. */
    await canvas.focus();
    await page.keyboard.press('ArrowLeft');
    await expect
      .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
      .toBe('translate(140px, 35px) scale(1.25)');
    await page.keyboard.press('0');
    await expect
      .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
      .toBe('translate(0px, 0px) scale(1)');

    /* Export dropdown remains accessible and lists SVG & PNG options. */
    const exportButton = messages.getByRole('button', { name: en.com_ui_export_mermaid }).first();
    await exportButton.click();
    await expect(page.getByRole('menuitem', { name: en.com_ui_export_svg })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: en.com_ui_export_png })).toBeVisible();
    await page.keyboard.press('Escape');

    /* Expand into Artifact panel and verify expanded pan + Reset semantics. */
    await messages.getByRole('button', { name: en.com_ui_open_as_artifact, exact: true }).click();
    const artifactCanvas = page.getByTestId('mermaid-artifact-canvas');
    await expect(artifactCanvas).toBeVisible({ timeout: 20_000 });
    const artifactImg = artifactCanvas.getByRole('img', { name: en.com_ui_mermaid_diagram });
    await expect(artifactImg).toBeVisible();

    /* On mobile, the Artifact sheet slides up over 300ms; wait for transform/opacity to settle. */
    await expect
      .poll(() =>
        page.locator('#artifact-viewer').evaluate((el) => {
          const style = getComputedStyle(el);
          if (style.opacity !== '1') {
            return false;
          }
          const m = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform);
          return Math.abs(m.m41) < 0.5 && Math.abs(m.m42) < 0.5;
        }),
      )
      .toBe(true);

    const aBox = await artifactCanvas.boundingBox();
    expect(aBox).not.toBeNull();
    const ax = aBox!.x + aBox!.width / 2;
    const ay = aBox!.y + aBox!.height / 2;
    await page.mouse.move(ax, ay);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(ax + i * 5, ay + i * 3);
    }
    await page.mouse.up();
    await expect
      .poll(() => artifactImg.evaluate((el) => el.parentElement?.style.transform ?? ''))
      .toBe('translate(40px, 24px) scale(1)');

    await artifactCanvas.focus();
    await page.keyboard.press('0');
    await expect
      .poll(() => artifactImg.evaluate((el) => el.parentElement?.style.transform ?? ''))
      .toBe('translate(0px, 0px) scale(1)');
  });

  test('Trace Timeline brush scrub caches bounds on pointerdown, commits exact selection, aborts on pointercancel, and keeps scale/keyboard controls working @scenario:trace-timeline-scrub-coalesced-and-precise', async ({
    page,
  }) => {
    const conversationId = unique('e2e-trace-scrub');
    const now = new Date(0).toISOString();
    const traceRecords = buildTraceRecords(conversationId);

    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const config = await response.json();
        await route.fulfill({
          response,
          json: {
            ...config,
            interface: { ...(config.interface ?? {}), traceViewer: { enabled: true } },
          },
        });
      },
    );
    await page.route(/\/api\/traces\/[^/]+\/availability$/, (route) =>
      route.fulfill({ json: { available: true } }),
    );
    await page.route(/\/api\/traces\/[^/]+\/records(?:\?.*)?$/, (route) =>
      route.fulfill({ json: { records: traceRecords } }),
    );
    await routeConversation(page, conversationId, [
      {
        messageId: `${conversationId}-msg-0`,
        conversationId,
        parentMessageId: NO_PARENT,
        isCreatedByUser: false,
        sender: 'Assistant',
        endpoint: 'Mock Provider A',
        model: 'mock-model-a',
        text: 'Trace fixture ready.',
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await page.goto(`/c/${conversationId}`, { timeout: 30_000 });
    await expect(messagesView(page).getByText('Trace fixture ready.')).toBeVisible({
      timeout: 20_000,
    });

    const headerTraceButton = page.getByTestId('header-trace-button');
    if (await headerTraceButton.isVisible()) {
      await headerTraceButton.click();
    } else {
      await page.locator('#header-menu-button').click();
      await page.getByRole('menuitem', { name: en.com_ui_trace_view }).click();
    }

    const viewer = page.getByTestId('trace-viewer');
    const overview = page.getByTestId('trace-overview');
    await expect(overview).toBeVisible({ timeout: 20_000 });

    /* Instrument getBoundingClientRect on overview to prove bounds are cached on pointerdown. */
    await overview.evaluate((el) => {
      const orig = el.getBoundingClientRect.bind(el);
      (window as unknown as { __traceRectReads: number }).__traceRectReads = 0;
      el.getBoundingClientRect = () => {
        (window as unknown as { __traceRectReads: number }).__traceRectReads += 1;
        return orig();
      };
    });

    const box = await overview.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width * 0.2;
    const endX = box!.x + box!.width * 0.7;
    const midY = box!.y + box!.height / 2;

    /* Reset counter right after boundingBox() call before scrubbing. */
    await page.evaluate(() => {
      (window as unknown as { __traceRectReads: number }).__traceRectReads = 0;
    });

    await page.mouse.move(startX, midY);
    await page.mouse.down();
    for (let i = 1; i <= 15; i++) {
      await page.mouse.move(startX + ((endX - startX) * i) / 15, midY);
    }

    /* Draft overlay uses two transformed dashed edges and incurred exactly 1 rect read. */
    const selection = page.getByTestId('trace-overview-selection');
    await expect(selection).toHaveAttribute('data-draft', 'true');
    const duringDrag = await page.evaluate(() => ({
      reads: (window as unknown as { __traceRectReads: number }).__traceRectReads,
      edges:
        document.querySelector('[data-testid="trace-overview-selection"]')?.children.length ?? 0,
    }));
    expect(duringDrag.reads).toBe(1);
    expect(duringDrag.edges).toBe(2);

    await page.mouse.up();
    await expect(selection).not.toHaveAttribute('data-draft');
    const committedText = await viewer.locator('[aria-live="polite"]').first().textContent();
    expect(committedText).toBeTruthy();

    /* Pointer cancel mid-drag aborts without mutating the committed selection. */
    await overview.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      el.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 42,
          clientX: rect.left + rect.width * 0.05,
          clientY: y,
        }),
      );
      el.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 42,
          clientX: rect.left + rect.width * 0.95,
          clientY: y,
        }),
      );
      el.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          pointerId: 42,
          clientX: rect.left + rect.width * 0.95,
          clientY: y,
        }),
      );
    });
    await expect(selection).not.toHaveAttribute('data-draft');
    expect(await viewer.locator('[aria-live="polite"]').first().textContent()).toBe(committedText);

    /* Scale toggle and keyboard zoom/Escape continue to work cleanly. */
    await viewer.getByRole('button', { name: en.com_ui_trace_scale_duration }).click();
    await expect(overview).toHaveAttribute('data-scale', 'time');
    await expect(page.getByTestId('trace-overview-selection')).toHaveCount(0);

    await overview.focus();
    await page.keyboard.press('+');
    await expect(page.getByTestId('trace-overview-selection')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('trace-overview-selection')).toHaveCount(0);
  });

  test('Waveform caches color across frames, recolors on theme/scale changes, throttles under reduced motion, and cleans up captures @scenario:waveform-dictation-cached-color-and-reduced-motion', async ({
    page,
  }) => {
    await page.route('**/api/files/speech/config/get', (route) =>
      route.fulfill({ json: { sttExternal: true, engineSTT: 'external', speechToText: true } }),
    );
    await page.route('**/api/files/speech/stt', (route) =>
      route.fulfill({ json: { text: 'synthetic dictation' } }),
    );
    await page.addInitScript(() => {
      for (const [key, value] of Object.entries({
        engineSTT: 'external',
        speechToText: true,
        autoTranscribeAudio: false,
        autoSendText: -1,
      })) {
        localStorage.setItem(key, JSON.stringify(value));
      }
      const streams: MediaStream[] = [];
      const w = window as unknown as {
        __waveMetrics: { colorReads: number; fills: number; fillStyles: string[] };
        __liveTracks: () => number;
      };
      w.__waveMetrics = { colorReads: 0, fills: 0, fillStyles: [] };
      w.__liveTracks = () =>
        streams.flatMap((s) => s.getAudioTracks()).filter((t) => t.readyState === 'live').length;

      const origGcs = window.getComputedStyle;
      window.getComputedStyle = function (el: Element, pseudo?: string | null) {
        const style = origGcs.call(this, el, pseudo);
        if (el.tagName === 'CANVAS') {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === 'color') {
                w.__waveMetrics.colorReads += 1;
              }
              const val = target[prop as keyof CSSStyleDeclaration];
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
        return style;
      };

      const origGetCtx = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        type: string,
        ...args: unknown[]
      ) {
        const ctx = origGetCtx.call(this, type as '2d', ...(args as []));
        if (type === '2d' && ctx != null && !(ctx as { __instrumented?: boolean }).__instrumented) {
          (ctx as { __instrumented?: boolean }).__instrumented = true;
          const origFill = ctx.fill.bind(ctx);
          ctx.fill = (...fillArgs: Parameters<CanvasRenderingContext2D['fill']>) => {
            w.__waveMetrics.fills += 1;
            const currentStyle = String(ctx.fillStyle);
            if (!w.__waveMetrics.fillStyles.includes(currentStyle)) {
              w.__waveMetrics.fillStyles.push(currentStyle);
            }
            return origFill(...fillArgs);
          };
        }
        return ctx;
      } as typeof HTMLCanvasElement.prototype.getContext;

      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: async () => {
          const context = new AudioContext();
          const output = context.createMediaStreamDestination();
          const tone = context.createOscillator();
          tone.frequency.value = 440;
          tone.connect(output);
          tone.start();
          streams.push(output.stream);
          return output.stream;
        },
      });
    });

    const composer = page.locator('form:has(#prompt-textarea)');
    const micButton = composer.getByRole('button', { name: en.com_ui_use_micrphone, exact: true });
    const cancelButton = composer.getByRole('button', { name: en.com_ui_cancel, exact: true });

    await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
    await micButton.click();
    const canvas = composer.locator('canvas');
    await expect(canvas).toBeVisible();
    await page.waitForTimeout(150);

    /* Steady normal dictation reads computed canvas color zero times per frame. */
    await page.evaluate(() => {
      const m = (
        window as unknown as {
          __waveMetrics: { colorReads: number; fills: number; fillStyles: string[] };
        }
      ).__waveMetrics;
      m.colorReads = 0;
      m.fills = 0;
      m.fillStyles = [];
    });
    await page.waitForTimeout(400);
    const steady = await page.evaluate(
      () =>
        (
          window as unknown as {
            __waveMetrics: { colorReads: number; fills: number; fillStyles: string[] };
          }
        ).__waveMetrics,
    );
    expect(steady.fills).toBeGreaterThan(5);
    expect(steady.colorReads).toBe(0);

    /* Toggling dark/light class and --ui-scale mid-dictation recolors the bars cleanly. */
    await page.evaluate(() => {
      document.documentElement.classList.toggle('dark');
      document.documentElement.style.setProperty('--ui-scale', '1.1');
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __waveMetrics: { fillStyles: string[] } }).__waveMetrics
              .fillStyles.length,
        ),
      )
      .toBeGreaterThanOrEqual(2);

    await cancelButton.click();
    await expect(micButton).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __liveTracks: () => number }).__liveTracks()),
      )
      .toBe(0);

    /* Under prefers-reduced-motion: reduce, redraws throttle to SAMPLE_MS (~55ms) instead of 60Hz. */
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await micButton.click();
    await expect(canvas).toBeVisible();
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      const m = (
        window as unknown as {
          __waveMetrics: { colorReads: number; fills: number; fillStyles: string[] };
        }
      ).__waveMetrics;
      m.colorReads = 0;
      m.fills = 0;
      m.fillStyles = [];
    });
    await page.waitForTimeout(450);
    const reduced = await page.evaluate(
      () =>
        (window as unknown as { __waveMetrics: { colorReads: number; fills: number } })
          .__waveMetrics,
    );
    expect(reduced.colorReads).toBe(0);
    expect(reduced.fills).toBeGreaterThanOrEqual(3);
    expect(reduced.fills).toBeLessThanOrEqual(14);

    await cancelButton.click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __liveTracks: () => number }).__liveTracks()),
      )
      .toBe(0);
  });
});

test.describe('fold rail hover-scoped observers (desktop pointer)', () => {
  test.use(DESKTOP);

  test('idle open folds skip ancestor ResizeObserver callbacks while hovering activates full ancestor topology and fresh re-entry @scenario:fold-rail-hover-scoped-observers-and-topology', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const w = window as unknown as {
        __foldObserver: { ancestorObserves: number; ancestorCallbacks: number };
      };
      w.__foldObserver = { ancestorObserves: 0, ancestorCallbacks: 0 };
      const OrigRO = window.ResizeObserver;
      window.ResizeObserver = class extends OrigRO {
        private observesRoot = false;
        constructor(cb: ResizeObserverCallback) {
          super((entries, obs) => {
            if (this.observesRoot) {
              w.__foldObserver.ancestorCallbacks += 1;
            }
            return cb(entries, obs);
          });
        }
        observe(target: Element, options?: ResizeObserverOptions) {
          if (target === document.documentElement || target === document.body) {
            this.observesRoot = true;
            w.__foldObserver.ancestorObserves += 1;
          }
          return super.observe(target, options);
        }
      };
    });

    const conversationId = unique('e2e-fold-observers');
    await routeConversation(page, conversationId, buildFoldMessages(conversationId, 4));
    await page.goto(`/c/${conversationId}`, { timeout: 30_000 });
    await expect(messagesView(page).getByText('Fold rail stage 4 done.')).toBeVisible({
      timeout: 20_000,
    });

    /* Expand all 4 outer activity phases while pointer stays away from folds. */
    const phaseHeaders = messagesView(page).getByRole('button', { name: /^Investigated stage/ });
    const count = await phaseHeaders.count();
    expect(count).toBe(4);
    for (let i = 0; i < count; i++) {
      const header = phaseHeaders.nth(i);
      if ((await header.getAttribute('aria-expanded')) !== 'true') {
        await header.click();
      }
    }
    await page.mouse.move(5, 5);
    await page.waitForTimeout(250);

    /* Static FoldRail trees stay rendered without hover, while useFoldPath observes 0 ancestors. */
    const lastPhasePanel = messagesView(page).getByTestId('activity-phase-panel').last();
    const phaseRail: Locator = lastPhasePanel.locator('> div > [data-testid="fold-rail"]');
    await expect(phaseRail.getByTestId('fold-rail-tree')).toBeVisible();
    await expect(phaseRail).toHaveAttribute('data-centers', /^\d+(?:,\d+)+$/);

    await page.evaluate(() => {
      const w = window as unknown as {
        __foldObserver: { ancestorObserves: number; ancestorCallbacks: number };
      };
      w.__foldObserver.ancestorObserves = 0;
      w.__foldObserver.ancestorCallbacks = 0;
    });

    /* Grow transcript height across 10 frames while idle: zero ancestor ResizeObserver callbacks. */
    await page.evaluate(async () => {
      const messages = document.querySelectorAll('.message-render');
      const target = messages[messages.length - 1];
      const growth = document.createElement('div');
      target?.appendChild(growth);
      for (let i = 0; i < 10; i++) {
        const p = document.createElement('p');
        p.textContent = `Idle growth line ${i}`;
        growth.appendChild(p);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      growth.remove();
    });
    const idleStats = await page.evaluate(
      () =>
        (
          window as unknown as {
            __foldObserver: { ancestorObserves: number; ancestorCallbacks: number };
          }
        ).__foldObserver,
    );
    expect(idleStats.ancestorCallbacks).toBe(0);

    /* Open nested group inside last phase and hover a nested row: activates full ancestor topology. */
    const nestedGroupHeader = lastPhasePanel.getByRole('button', { name: /^Verified stage 4/ });
    await nestedGroupHeader.click();
    await expect(nestedGroupHeader).toHaveAttribute('aria-expanded', 'true');
    const nestedPanel = lastPhasePanel.getByTestId('tool-call-group-panel').last();
    const nestedRail = nestedPanel.locator('> div > [data-testid="fold-rail"]');
    const nestedRow = nestedPanel.getByRole('button', { name: /^Ran / }).first();
    await nestedRow.hover();

    const centersBefore = (await phaseRail.getAttribute('data-centers')) ?? '';
    const lastBranchIndex = String(centersBefore.split(',').length - 1);
    await expect(nestedRail).toHaveAttribute('data-fold-lit', '0');
    await expect(phaseRail).toHaveAttribute('data-fold-lit', lastBranchIndex);
    const phasePathBefore = await phaseRail.getByTestId('fold-rail-path').getAttribute('d');
    expect(phasePathBefore).toBeTruthy();

    const activeObserves = await page.evaluate(
      () =>
        (window as unknown as { __foldObserver: { ancestorObserves: number } }).__foldObserver
          .ancestorObserves,
    );
    expect(activeObserves).toBeGreaterThan(0);

    /* Leaving clears lit rails and disconnects ancestor observers. */
    await page.mouse.move(5, 5);
    await expect(nestedRail).not.toHaveAttribute('data-fold-lit');
    await expect(phaseRail).not.toHaveAttribute('data-fold-lit');

    /* Re-entering after an un-hovered fold change reads fresh geometry cleanly. */
    const firstGroupHeader = lastPhasePanel.getByRole('button', { name: /^Read stage 4/ });
    await firstGroupHeader.evaluate((el) => (el as HTMLElement).click());
    await expect(firstGroupHeader).toHaveAttribute('aria-expanded', 'true');
    await expect(phaseRail).not.toHaveAttribute('data-fold-lit');
    await expect.poll(() => phaseRail.getAttribute('data-centers')).not.toBe(centersBefore);
    await nestedRow.hover();
    await expect(nestedRail).toHaveAttribute('data-fold-lit', '0');
    await expect(phaseRail).toHaveAttribute('data-fold-lit', lastBranchIndex);
    await expect
      .poll(() => phaseRail.getByTestId('fold-rail-path').getAttribute('d'))
      .not.toBe(phasePathBefore);
  });
});
