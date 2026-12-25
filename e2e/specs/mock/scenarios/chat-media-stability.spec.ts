import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
  withMongo,
} from '../db';
import type { SeedMessage } from '../db';
import { getAccessToken, messagesView, NEW_CHAT_PATH, requestJson } from '../helpers';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width: number, height: number, r = 37, g = 99, b = 235): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(row);
  }
  const idat = deflateSync(Buffer.concat(rows));
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function seedChat(title: string, build: (conversationId: string) => SeedMessage[]) {
  const conversationId = randomUUID();
  const { email } = getE2EUser();
  await seedConversations(email, [{ conversationId, title, updatedAt: new Date() }]);
  await seedMessages(email, conversationId, build(conversationId));
  return conversationId;
}

async function cleanupChat(conversationId: string) {
  await deleteMessagesByConversation([conversationId]);
  await deleteConversations([conversationId]);
}

async function seedImageFile(doc: {
  file_id: string;
  filename: string;
  filepath: string;
  width?: number;
  height?: number;
}) {
  const { email } = getE2EUser();
  await withMongo(async (db) => {
    const owner = await db.collection('users').findOne({ email });
    if (!owner) {
      throw new Error(`E2E seed: user "${email}" not found`);
    }
    const now = new Date();
    await db.collection('files').insertOne({
      ...doc,
      user: owner._id,
      tenantId: owner.tenantId,
      object: 'file',
      type: 'image/png',
      source: 'local',
      context: 'message_attachment',
      bytes: 2048,
      embedded: false,
      usage: 0,
      createdAt: now,
      updatedAt: now,
    });
  });
}

async function deleteSeededFiles(fileIds: string[]) {
  await withMongo(async (db) => {
    await db.collection('files').deleteMany({ file_id: { $in: fileIds } });
  });
}

async function installShiftTracker(page: Page) {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __mediaPhase: string;
      __mediaShifts: Array<{ phase: string; value: number; afterInput: boolean }>;
    };
    win.__mediaPhase = 'init';
    win.__mediaShifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<
        PerformanceEntry & { value: number; hadRecentInput: boolean }
      >) {
        win.__mediaShifts.push({
          phase: win.__mediaPhase,
          value: entry.value,
          afterInput: entry.hadRecentInput,
        });
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
}

async function shareConversation(page: Page, conversationId: string): Promise<string> {
  const token = await getAccessToken(page);
  const { shareId } = await requestJson<{ shareId?: string }>(page, {
    path: `/api/share/${conversationId}`,
    token,
    method: 'POST',
    body: {},
  });
  if (!shareId) {
    throw new Error('Expected share endpoint to return a shareId');
  }
  return shareId;
}

test.describe('chat media loading, scroll lock, and lightbox pan/zoom', () => {
  test('stored markdown attachments reserve exact height on chat and signed-out share links without stretching unknown external images @scenario:chat-media-markdown-dimensions', async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(90000);
    const chartFileId = randomUUID();
    const chartPath = '/images/e2e/chart-stored.png';
    const badgeUrl = 'https://media.e2e.invalid/small-badge.png';
    const chartPng = makePng(800, 450, 29, 78, 216);
    const badgePng = makePng(160, 48, 180, 83, 9);

    await seedImageFile({
      file_id: chartFileId,
      filename: 'chart-stored.png',
      filepath: chartPath,
      width: 800,
      height: 450,
    });
    const conversationId = await seedChat('Markdown image dimensions', (cid) => {
      const askId = randomUUID();
      const replyId = randomUUID();
      return [
        {
          messageId: askId,
          parentMessageId: NO_PARENT,
          text: 'Show the stored chart and small external badge.',
          isCreatedByUser: true,
          sender: 'User',
        },
        {
          messageId: replyId,
          parentMessageId: askId,
          text: '',
          isCreatedByUser: false,
          sender: 'Assistant',
          model: 'mock-model-a',
          content: [
            {
              type: 'text',
              text: [
                '![Architecture Chart](chart-stored.png)',
                '',
                'Paragraph directly below stored chart.',
                '',
                `![Small external badge](${badgeUrl})`,
              ].join('\n'),
            },
          ],
          attachments: [
            {
              file_id: chartFileId,
              filename: 'chart-stored.png',
              filepath: chartPath,
              type: 'image/png',
              width: 800,
              height: 450,
              conversationId: cid,
              messageId: replyId,
            },
          ],
        },
      ];
    });

    try {
      await installShiftTracker(page);
      let releaseChart!: () => void;
      const chartGate = new Promise<void>((resolve) => {
        releaseChart = resolve;
      });
      await page.route(`**${chartPath}`, async (route) => {
        await chartGate;
        await route.fulfill({ status: 200, contentType: 'image/png', body: chartPng });
      });
      await page.route(`${badgeUrl}*`, (route) =>
        route.fulfill({ status: 200, contentType: 'image/png', body: badgePng }),
      );

      await page.goto(`/c/${conversationId}`, { timeout: 20000 });
      const anchor = messagesView(page).getByText('Paragraph directly below stored chart.');
      await expect(anchor).toBeVisible({ timeout: 20000 });

      const chartImg = messagesView(page).getByRole('img', { name: 'Architecture Chart' });
      await expect(chartImg).toHaveAttribute('width', '800');
      await expect(chartImg).toHaveAttribute('height', '450');

      await page.evaluate(() => {
        (window as unknown as { __mediaPhase: string }).__mediaPhase = 'chart-decode';
      });
      const beforeBox = await chartImg.boundingBox();
      const beforeAnchor = await anchor.boundingBox();
      expect(beforeBox).not.toBeNull();
      expect(beforeAnchor).not.toBeNull();
      expect(beforeBox!.height).toBeGreaterThan(100);

      releaseChart();
      await expect
        .poll(() =>
          chartImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 800),
        )
        .toBe(true);

      const afterBox = await chartImg.boundingBox();
      const afterAnchor = await anchor.boundingBox();
      expect(Math.abs(afterBox!.height - beforeBox!.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(afterAnchor!.y - beforeAnchor!.y)).toBeLessThanOrEqual(1);

      const chatDecodeCls = await page.evaluate(() => {
        const shifts = (
          window as unknown as {
            __mediaShifts: Array<{ phase: string; value: number; afterInput: boolean }>;
          }
        ).__mediaShifts;
        return shifts
          .filter((s) => s.phase === 'chart-decode' && !s.afterInput)
          .reduce((acc, s) => acc + s.value, 0);
      });
      expect(chatDecodeCls).toBeLessThan(0.001);

      // Plain external small badge is not falsely stretched
      const badgeImg = messagesView(page).getByRole('img', { name: 'Small external badge' });
      await expect(badgeImg).toHaveCount(0);
      await messagesView(page)
        .getByRole('button', { name: /Small external badge/ })
        .click();
      await expect
        .poll(() =>
          badgeImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 160),
        )
        .toBe(true);
      const badgeBox = await badgeImg.boundingBox();
      expect(Math.round(badgeBox!.width)).toBe(160);
      expect(Math.round(badgeBox!.height)).toBe(48);

      // Signed-out /share/:shareId reserves identical height before decode
      const shareId = await shareConversation(page, conversationId);
      const vp = page.viewportSize() ?? { width: 1280, height: 800 };
      const anonContext = await browser.newContext({
        baseURL,
        viewport: vp,
        storageState: { cookies: [], origins: [] },
      });
      try {
        const sharePage = await anonContext.newPage();
        await installShiftTracker(sharePage);
        let releaseShareChart!: () => void;
        const shareGate = new Promise<void>((resolve) => {
          releaseShareChart = resolve;
        });
        await sharePage.route(`**/api/share/${shareId}/files/**`, async (route) => {
          await shareGate;
          await route.fulfill({ status: 200, contentType: 'image/png', body: chartPng });
        });
        await sharePage.route(`**${chartPath}`, async (route) => {
          await shareGate;
          await route.fulfill({ status: 200, contentType: 'image/png', body: chartPng });
        });
        await sharePage.route(`${badgeUrl}*`, (route) =>
          route.fulfill({ status: 200, contentType: 'image/png', body: badgePng }),
        );

        await sharePage.goto(`/share/${shareId}`, { timeout: 20000 });
        const shareAnchor = sharePage.getByText('Paragraph directly below stored chart.');
        await expect(shareAnchor).toBeVisible({ timeout: 20000 });
        const shareImg = sharePage.getByRole('img', { name: 'Architecture Chart' });
        await expect(shareImg).toHaveAttribute('width', '800');
        await expect(shareImg).toHaveAttribute('height', '450');

        await sharePage.evaluate(() => {
          (window as unknown as { __mediaPhase: string }).__mediaPhase = 'share-decode';
        });
        const shareBeforeY = (await shareAnchor.boundingBox())!.y;

        releaseShareChart();
        await expect
          .poll(() =>
            shareImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 800),
          )
          .toBe(true);
        const shareAfterY = (await shareAnchor.boundingBox())!.y;
        expect(Math.abs(shareAfterY - shareBeforeY)).toBeLessThanOrEqual(1);

        const shareDecodeCls = await sharePage.evaluate(() => {
          const shifts = (
            window as unknown as {
              __mediaShifts: Array<{ phase: string; value: number; afterInput: boolean }>;
            }
          ).__mediaShifts;
          return shifts
            .filter((s) => s.phase === 'share-decode' && !s.afterInput)
            .reduce((acc, s) => acc + s.value, 0);
        });
        expect(shareDecodeCls).toBeLessThan(0.001);
      } finally {
        await anonContext.close();
      }
    } finally {
      await cleanupChat(conversationId);
      await deleteSeededFiles([chartFileId]);
    }
  });

  test('image metadata validation rejects corrupted or missing dimensions and broken chat images render semantic fallbacks @scenario:chat-media-image-metadata-and-fallbacks', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const legacyPath = '/images/e2e/legacy-wide.png';
    const corruptPath = '/images/e2e/corrupt-dims.png';
    const missingPartPath = '/images/e2e/missing-part.png';
    const missingMdPath = '/images/e2e/missing-md.png';

    const conversationId = await seedChat('Image metadata and fallbacks', () => {
      const askId = randomUUID();
      const replyId = randomUUID();
      return [
        {
          messageId: askId,
          parentMessageId: NO_PARENT,
          text: 'Check legacy attachment without dims.',
          isCreatedByUser: true,
          sender: 'User',
          files: [
            {
              file_id: randomUUID(),
              filename: 'legacy-wide.png',
              filepath: legacyPath,
              type: 'image/png',
            },
          ],
        },
        {
          messageId: replyId,
          parentMessageId: askId,
          text: '',
          isCreatedByUser: false,
          sender: 'Assistant',
          model: 'mock-model-a',
          content: [
            {
              type: 'text',
              text: `![Quarterly revenue chart](${missingMdPath})`,
            },
            {
              type: 'image_file',
              image_file: {
                file_id: randomUUID(),
                filename: 'corrupt-dims.png',
                filepath: corruptPath,
                width: -200,
                height: 400,
              },
            },
            {
              type: 'image_file',
              image_file: {
                file_id: randomUUID(),
                filename: 'missing-part.png',
                filepath: missingPartPath,
                width: 800,
                height: 600,
              },
            },
          ],
        },
      ];
    });

    try {
      await page.route(`**${legacyPath}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: makePng(800, 300, 4, 120, 87),
        }),
      );
      await page.route(`**${corruptPath}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: makePng(400, 300, 147, 51, 234),
        }),
      );
      await page.route(`**${missingPartPath}`, (route) =>
        route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }),
      );
      await page.route(`**${missingMdPath}`, (route) =>
        route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }),
      );

      await page.goto(`/c/${conversationId}`, { timeout: 20000 });
      const view = messagesView(page);

      // Legacy user attachment without stored dimensions preserves natural wide 800:300 ratio
      const legacyBtn = view.getByRole('button', { name: 'View legacy-wide.png in dialog' });
      await expect(legacyBtn).toBeVisible({ timeout: 20000 });
      await expect
        .poll(() =>
          legacyBtn
            .locator('img')
            .evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 800),
        )
        .toBe(true);
      const legacyBox = (await legacyBtn.boundingBox())!;
      expect(legacyBox.width / legacyBox.height).toBeGreaterThan(2.2);

      // Corrupted negative dimensions are ignored (no negative CSS ratio, not collapsed)
      const corruptBtn = view.getByRole('button', { name: 'View corrupt-dims.png in dialog' });
      await expect(corruptBtn).toBeVisible();
      await expect(corruptBtn).not.toHaveClass(/chat-image-sized/);
      const corruptRatio = await corruptBtn.evaluate((el) =>
        el.style.getPropertyValue('--chat-image-ratio'),
      );
      expect(corruptRatio).toBe('');
      await expect
        .poll(() =>
          corruptBtn
            .locator('img')
            .evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 400),
        )
        .toBe(true);
      expect((await corruptBtn.boundingBox())!.height).toBeGreaterThan(100);

      // Broken Image part shows semantic fallback preserving alt text and download button
      const partFallback = view.getByTestId('image-error-fallback');
      await expect(partFallback).toBeVisible();
      await expect(partFallback).toContainText('missing-part.png');
      await expect(partFallback).toContainText('Image unavailable');
      await expect(
        partFallback.getByRole('button', { name: 'Download missing-part.png' }),
      ).toBeVisible();

      // Broken MarkdownImage shows inline semantic fallback preserving alt text
      const mdFallback = view.getByTestId('markdown-image-fallback');
      await expect(mdFallback).toBeVisible();
      await expect(mdFallback).toHaveAttribute('role', 'img');
      await expect(mdFallback).toContainText('Quarterly revenue chart');
      await expect(mdFallback).toContainText('Image unavailable');
    } finally {
      await cleanupChat(conversationId);
    }
  });

  test('nested ImagePreview preserves parent dialog scroll lock and never clobbers body overflow @scenario:chat-media-preview-scroll-lock', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const sampleFileId = randomUUID();
    const samplePath = '/images/e2e/sample-preview.png';
    await seedImageFile({
      file_id: sampleFileId,
      filename: 'sample-preview.png',
      filepath: samplePath,
      width: 200,
      height: 150,
    });
    try {
      await page.route(`**${samplePath}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: makePng(200, 150, 220, 38, 38),
        }),
      );

      await page.goto(NEW_CHAT_PATH, { timeout: 20000 });
      await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
        timeout: 20000,
      });
      const navUser = page.getByTestId('nav-user');
      const openSidebar = page.locator('button[aria-label="Open sidebar"]:visible').first();
      await expect(navUser.or(openSidebar).filter({ visible: true }).first()).toBeVisible({
        timeout: 15000,
      });
      if (!(await navUser.isVisible())) {
        await openSidebar.click();
      }
      await expect(navUser).toBeVisible({ timeout: 15000 });
      await navUser.click();
      await page.getByText('File library').click();

      const previewTrigger = page.getByRole('button', {
        name: 'View sample-preview.png in full size',
      });
      await expect(previewTrigger).toBeVisible({ timeout: 15000 });

      const beforeState = await page.evaluate(() => ({
        bodyOverflow: document.body.style.overflow,
        scrollLocked: document.body.getAttribute('data-scroll-locked'),
        dialogs: document.querySelectorAll('[role="dialog"]').length,
      }));
      expect(beforeState.bodyOverflow).toBe('');
      expect(beforeState.scrollLocked).toBe('1');
      expect(beforeState.dialogs).toBe(1);

      await previewTrigger.click();
      await expect(page.getByRole('dialog')).toHaveCount(2);

      const previewDialog = page.getByRole('dialog').last();
      const previewChrome = await previewDialog.evaluate((node) => {
        const cs = getComputedStyle(node);
        return {
          bg: cs.backgroundColor,
          padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
          radius: cs.borderRadius,
          borders: [
            cs.borderTopWidth,
            cs.borderRightWidth,
            cs.borderBottomWidth,
            cs.borderLeftWidth,
          ],
        };
      });
      expect(previewChrome.bg).not.toBe('rgba(0, 0, 0, 0)');
      expect(previewChrome.padding).toEqual(['0px', '0px', '0px', '0px']);
      expect(previewChrome.radius).toBe('0px');
      expect(previewChrome.borders).toEqual(['0px', '0px', '0px', '0px']);

      const openState = await page.evaluate(() => ({
        bodyOverflow: document.body.style.overflow,
        scrollLocked: document.body.getAttribute('data-scroll-locked'),
      }));
      expect(openState.bodyOverflow).toBe('');
      expect(openState.scrollLocked).toBe('2');

      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(1);

      const afterState = await page.evaluate(() => ({
        bodyOverflow: document.body.style.overflow,
        scrollLocked: document.body.getAttribute('data-scroll-locked'),
      }));
      expect(afterState.bodyOverflow).toBe('');
      expect(afterState.scrollLocked).toBe('1');
      await expect(previewTrigger).toBeFocused();
    } finally {
      await deleteSeededFiles([sampleFileId]);
    }
  });

  test('DialogImage pans without fighting transitions, clamps bounds, resets zoom on Escape, and toggles Details on the compositor @scenario:chat-media-dialog-image-pan-zoom', async ({
    page,
  }) => {
    test.setTimeout(60000);
    const heroPath = '/images/e2e/hero-pan.png';
    const conversationId = await seedChat('DialogImage pan and zoom', () => {
      const askId = randomUUID();
      const replyId = randomUUID();
      return [
        {
          messageId: askId,
          parentMessageId: NO_PARENT,
          text: 'Generate hero image.',
          isCreatedByUser: true,
          sender: 'User',
        },
        {
          messageId: replyId,
          parentMessageId: askId,
          text: '',
          isCreatedByUser: false,
          sender: 'Assistant',
          model: 'mock-model-a',
          content: [
            {
              type: 'image_file',
              image_file: {
                file_id: randomUUID(),
                filename: 'hero-pan.png',
                filepath: heroPath,
                width: 1200,
                height: 800,
              },
            },
          ],
        },
      ];
    });

    try {
      await page.route(`**${heroPath}`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: makePng(1200, 800, 15, 118, 110),
        }),
      );

      await page.goto(`/c/${conversationId}`, { timeout: 20000 });
      const trigger = messagesView(page).getByRole('button', {
        name: 'View hero-pan.png in dialog',
      });
      await expect(trigger).toBeVisible({ timeout: 20000 });
      await trigger.click();

      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
      const dialogChrome = await dialog.evaluate((node) => {
        const cs = getComputedStyle(node);
        return {
          bg: cs.backgroundColor,
          padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
          radius: cs.borderRadius,
          borders: [
            cs.borderTopWidth,
            cs.borderRightWidth,
            cs.borderBottomWidth,
            cs.borderLeftWidth,
          ],
        };
      });
      expect(dialogChrome.bg).not.toBe('rgba(0, 0, 0, 0)');
      expect(dialogChrome.padding).toEqual(['0px', '0px', '0px', '0px']);
      expect(dialogChrome.radius).toBe('0px');
      expect(dialogChrome.borders).toEqual(['0px', '0px', '0px', '0px']);

      const img = dialog.locator('img').first();
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 1200))
        .toBe(true);
      const box = (await img.boundingBox())!;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;

      // Double-click zooms to 2x
      await page.mouse.dblclick(cx, cy);
      await expect
        .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
        .toContain('scale(2)');

      // Drag pan disables competing CSS transform transitions and stays clamped inside viewport
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 120, cy + 80, { steps: 6 });
      const midDrag = await img.evaluate((el) => {
        const panLayer = el.parentElement;
        return {
          transitionProp: panLayer ? getComputedStyle(panLayer).transitionProperty : '',
          transformTransitions: document
            .getAnimations()
            .filter(
              (a) =>
                a.playState === 'running' &&
                'transitionProperty' in a &&
                (a as CSSTransition).transitionProperty === 'transform',
            ).length,
        };
      });
      expect(midDrag.transitionProp).toBe('none');
      expect(midDrag.transformTransitions).toBe(0);

      // Extreme drag stays clamped so the image remains visible in viewport
      await page.mouse.move(cx + 2400, cy + 2400, { steps: 4 });
      await page.mouse.up();
      const clamped = await img.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          visible:
            r.right > 0 && r.left < window.innerWidth && r.bottom > 0 && r.top < window.innerHeight,
          transform: el.parentElement?.style.transform ?? '',
        };
      });
      expect(clamped.visible).toBe(true);
      expect(clamped.transform).toContain('scale(2)');

      // First Escape resets zoom without closing the dialog
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
      await expect
        .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
        .toContain('scale(1)');

      // Keyboard '+' zooms in and '0' resets
      await page.keyboard.press('+');
      await expect
        .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
        .toContain('scale(1.25)');
      await page.keyboard.press('0');
      await expect
        .poll(() => img.evaluate((el) => el.parentElement?.style.transform ?? ''))
        .toContain('scale(1)');

      // Closed details panel does not cast an edge shadow across the viewport
      const closedPanelShadow = await dialog.evaluate((dlg) => {
        const panel = dlg.querySelector('[data-side-panel]');
        return panel ? getComputedStyle(panel).boxShadow : '';
      });
      expect(closedPanelShadow).toBe('none');

      // Details toggle uses compositor transforms without margin-inline-end reflow
      const detailsBtn = dialog.getByRole('button', { name: /image details/i }).first();
      await detailsBtn.click();
      const detailsProps = await dialog.evaluate((dlg) => {
        const btnsBar = dlg.querySelector('.top-4.z-20.flex');
        const imgWrap = dlg.querySelector('img')?.closest('.relative')?.parentElement;
        return {
          btnsTransition: btnsBar ? getComputedStyle(btnsBar).transitionProperty : '',
          imgWrapTransition: imgWrap ? getComputedStyle(imgWrap).transitionProperty : '',
          imgWrapMarginRight: imgWrap ? getComputedStyle(imgWrap).marginRight : '',
        };
      });
      expect(detailsProps.btnsTransition).not.toBe('all');
      expect(detailsProps.imgWrapTransition).not.toBe('all');
      expect(detailsProps.imgWrapMarginRight).toBe('0px');

      // Reduced motion disables transitions on panel and pan layer
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const reduced = await dialog.evaluate((dlg) => {
        const panel = dlg.querySelector('[data-side-panel]');
        const panLayer = dlg.querySelector('img')?.parentElement;
        return {
          panelTransition: panel ? getComputedStyle(panel).transitionProperty : '',
          panTransition: panLayer ? getComputedStyle(panLayer).transitionProperty : '',
        };
      });
      expect(reduced.panelTransition).toBe('none');
      expect(reduced.panTransition).toBe('none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      // Escape at 1x closes the dialog cleanly
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    } finally {
      await cleanupChat(conversationId);
    }
  });
});
