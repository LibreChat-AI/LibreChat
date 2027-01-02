import zlib from 'node:zlib';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { expect, test } from '../fixtures';

/**
 * Verifies proportional non-square avatar cropping, SSO logo containment, broken-image
 * fallbacks across auth, chat icons, model selector, and workspace tiles, and recovery
 * when an image source changes after a prior load failure.
 */

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(
  width: number,
  height: number,
  bg: [number, number, number],
  dot: [number, number, number],
): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 4));
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.4;
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const color = dx * dx + dy * dy <= radius * radius ? dot : bg;
      const offset = row + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const WIDE_PNG = makePng(600, 60, [29, 78, 216], [250, 204, 21]);
const TALL_PNG = makePng(60, 600, [4, 120, 87], [253, 224, 71]);
const SQUARE_PNG = makePng(128, 128, [109, 40, 217], [52, 211, 153]);

async function installMockImages(page: Page, counts?: Map<string, number>) {
  await page.route('**/__mock_img/**', async (route) => {
    const url = new URL(route.request().url());
    if (counts) {
      counts.set(url.pathname, (counts.get(url.pathname) ?? 0) + 1);
    }
    if (url.pathname.includes('404')) {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
      return;
    }
    if (url.pathname.includes('wide')) {
      await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_PNG });
      return;
    }
    if (url.pathname.includes('tall')) {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TALL_PNG });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: SQUARE_PNG });
  });
}

async function ensureNavUserVisible(page: Page) {
  const navUser = page.getByTestId('nav-user');
  const openSidebar = page.getByRole('button', { name: /open sidebar|toggle sidebar/i }).first();
  await expect(navUser.or(openSidebar)).toBeVisible({ timeout: 20000 });
  if (!(await navUser.isVisible().catch(() => false))) {
    await openSidebar.click();
  }
  await expect(navUser).toBeVisible({ timeout: 20000 });
  return navUser;
}

test.describe('signed-out auth SSO logos', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('SSO buttons contain wide logos, fall back on 404, and hold at 320px dark RTL @scenario:auth-sso-logo-fallback-and-contain', async ({
    page,
  }) => {
    const requestCounts = new Map<string, number>();
    await installMockImages(page, requestCounts);
    await page.route(
      (url) => url.pathname === '/api/config',
      async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({
          response,
          json: {
            ...body,
            emailLoginEnabled: true,
            socialLoginEnabled: true,
            socialLogins: ['openid', 'saml'],
            openidLoginEnabled: true,
            openidLabel: 'Continue with Northwind OIDC',
            openidImageUrl: '/__mock_img/404-openid.png',
            samlLoginEnabled: true,
            samlLabel: 'Continue with Northwind SAML',
            samlImageUrl: '/__mock_img/wide-saml.png',
          },
        });
      },
    );

    await page.goto('/login');
    const openid = page.getByTestId('openid');
    const saml = page.getByTestId('saml');
    await expect(openid).toBeVisible({ timeout: 20000 });
    await expect(saml).toBeVisible();

    await expect.poll(() => openid.locator('svg').count()).toBe(1);
    expect(await openid.locator('img').count()).toBe(0);
    expect(await openid.getAttribute('href')).toContain('/oauth/openid');
    const failedOpenidRequestsAfterFallback = requestCounts.get('/__mock_img/404-openid.png') ?? 0;
    expect(failedOpenidRequestsAfterFallback).toBeGreaterThanOrEqual(1);

    const samlImg = saml.locator('img');
    await expect(samlImg).toBeVisible();
    const samlMetrics = await samlImg.evaluate((el: HTMLImageElement) => {
      const rect = el.getBoundingClientRect();
      return {
        naturalWidth: el.naturalWidth,
        naturalHeight: el.naturalHeight,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        objectFit: getComputedStyle(el).objectFit,
        alt: el.getAttribute('alt'),
      };
    });
    expect(samlMetrics).toEqual({
      naturalWidth: 600,
      naturalHeight: 60,
      width: 20,
      height: 20,
      objectFit: 'contain',
      alt: '',
    });

    // Dark + RTL + 320px stays within viewport with intact hit targets and no extra failed requests
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
      document.documentElement.setAttribute('dir', 'rtl');
    });
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    expect(requestCounts.get('/__mock_img/404-openid.png')).toBe(failedOpenidRequestsAfterFallback);
  });
});

test.describe('signed-in avatars, endpoints, and workspace tiles', () => {
  test.describe.configure({ timeout: 60000 });

  test('wide and tall avatars crop proportionally and recover after a prior failure @scenario:avatar-proportions-and-recovery', async ({
    page,
  }) => {
    const requestCounts = new Map<string, number>();
    let currentAvatar = '/__mock_img/wide-user.png';
    await installMockImages(page, requestCounts);
    await page.route('**/api/user', async (route) => {
      const response = await route.fetch();
      const user = await response.json();
      await route.fulfill({
        response,
        json: { ...user, name: 'Ada Lovelace', avatar: currentAvatar },
      });
    });
    await page.route('**/api/files/images/avatar', async (route) => {
      currentAvatar = '/__mock_img/recovered-user.png';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: currentAvatar }),
      });
    });

    await page.goto(NEW_CHAT_PATH);
    let navUser = await ensureNavUserVisible(page);

    const readAvatarImg = () =>
      navUser.locator('img').evaluate((el: HTMLImageElement) => {
        const rect = el.getBoundingClientRect();
        return {
          src: el.getAttribute('src'),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          naturalWidth: el.naturalWidth,
          naturalHeight: el.naturalHeight,
          objectFit: getComputedStyle(el).objectFit,
          opacity: getComputedStyle(el).opacity,
        };
      });

    await expect(navUser.locator('img')).toBeVisible({ timeout: 20000 });
    await expect.poll(readAvatarImg).toMatchObject({
      src: '/__mock_img/wide-user.png',
      naturalWidth: 600,
      naturalHeight: 60,
      objectFit: 'cover',
      opacity: '1',
    });
    const wideBox = await readAvatarImg();
    expect(wideBox.width).toBe(wideBox.height);

    // Tall 60x600 avatar keeps identical square circle cover crop
    currentAvatar = '/__mock_img/tall-user.png';
    await page.reload();
    navUser = await ensureNavUserVisible(page);
    await expect(navUser.locator('img')).toBeVisible({ timeout: 20000 });
    await expect.poll(readAvatarImg).toMatchObject({
      src: '/__mock_img/tall-user.png',
      naturalWidth: 60,
      naturalHeight: 600,
      objectFit: 'cover',
      opacity: '1',
    });
    const tallBox = await readAvatarImg();
    expect(tallBox.width).toBe(tallBox.height);

    // Broken 404 avatar falls back cleanly to circular SVG, then recovers in-place on upload (BU-C01)
    currentAvatar = '/__mock_img/404-user.png';
    await page.reload();
    navUser = await ensureNavUserVisible(page);
    await expect.poll(() => navUser.locator('img').count()).toBe(0);
    await expect(navUser.locator('svg').first()).toBeVisible();
    const failedAvatarRequestsAfterFallback = requestCounts.get('/__mock_img/404-user.png') ?? 0;
    expect(failedAvatarRequestsAfterFallback).toBeGreaterThanOrEqual(1);

    const fallbackBox = await navUser
      .locator('div[aria-hidden="true"]')
      .first()
      .evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      });
    expect(fallbackBox.width).toBe(fallbackBox.height);
    expect(fallbackBox.width).toBe(wideBox.width);

    // Upload a new avatar via Settings -> Account -> Change picture while Avatar stays mounted
    await navUser.click();
    await page.getByRole('menuitem', { name: 'Settings' }).click();
    const accountTab = page.getByRole('tab', { name: 'Account' });
    await expect(accountTab).toBeVisible({ timeout: 10000 });
    await accountTab.click();
    await page.getByRole('button', { name: 'Change picture' }).click();

    const fileInput = page.locator('input[type="file"][accept*=".png"]').last();
    await fileInput.setInputFiles({
      name: 'avatar.png',
      mimeType: 'image/png',
      buffer: SQUARE_PNG,
    });
    const uploadBtn = page.getByRole('button', { name: 'Upload' });
    await expect(uploadBtn).toBeVisible({ timeout: 10000 });
    await uploadBtn.click();

    // Close avatar dialog and settings dialog, then verify mounted Avatar recovered without reload
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    navUser = await ensureNavUserVisible(page);
    await expect.poll(() => navUser.locator('img').count(), { timeout: 15000 }).toBe(1);
    await expect.poll(readAvatarImg).toMatchObject({
      src: '/__mock_img/recovered-user.png',
      naturalWidth: 128,
      naturalHeight: 128,
      objectFit: 'cover',
      opacity: '1',
    });
    expect(requestCounts.get('/__mock_img/404-user.png')).toBe(failedAvatarRequestsAfterFallback);
    expect(requestCounts.get('/__mock_img/recovered-user.png')).toBe(1);
  });

  test('broken agent and endpoint icons fall back cleanly across workspace tiles, header selector, and chat @scenario:endpoint-and-workspace-image-fallbacks', async ({
    page,
  }) => {
    await installMockImages(page);
    await page.addInitScript(() => {
      localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    });

    const mockAgents = [
      {
        id: 'agent_broken_e2e',
        name: 'Broken Avatar Agent',
        description: 'Avatar returns HTTP 404',
        avatar: { filepath: '/__mock_img/404-agent.png', source: 'local' },
        provider: 'Mock Provider A',
        model: 'mock-model-a',
        isEditable: true,
      },
      {
        id: 'agent_wide_e2e',
        name: 'Wide Avatar Agent',
        description: 'Panoramic avatar',
        avatar: { filepath: '/__mock_img/wide-agent.png', source: 'local' },
        provider: 'Mock Provider A',
        model: 'mock-model-a',
        isEditable: true,
      },
    ];

    await page.route(/\/api\/agents(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          object: 'list',
          data: mockAgents,
          first_id: 'agent_broken_e2e',
          last_id: 'agent_wide_e2e',
          has_more: false,
        }),
      });
    });

    await page.route(/\/api\/agents\/agent_broken_e2e(\/expanded)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockAgents[0]),
      });
    });

    // 1. Workspace Agents list picture fallback & proportional cover crop
    await page.goto('/workspace/agents');
    const brokenRow = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: /Broken Avatar Agent/ }) });
    const wideRow = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: /Wide Avatar Agent/ }) });
    await expect(brokenRow).toBeVisible({ timeout: 20000 });
    await expect(wideRow).toBeVisible();

    await expect.poll(() => brokenRow.locator('img').count()).toBe(0);
    await expect(brokenRow.locator('svg').first()).toBeVisible();

    const wideRowImg = await wideRow.locator('img').evaluate((el: HTMLImageElement) => {
      const rect = el.getBoundingClientRect();
      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        naturalWidth: el.naturalWidth,
        objectFit: getComputedStyle(el).objectFit,
      };
    });
    expect(wideRowImg).toEqual({
      width: 36,
      height: 36,
      naturalWidth: 600,
      objectFit: 'cover',
    });

    // 2. Chat thread with broken agent avatar: ModelSelector pill + MessageEndpointIcon
    const convoId = '22222222-2222-4222-8222-222222222222';
    await page.route(`**/api/convos/${convoId}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          conversationId: convoId,
          title: 'Broken Agent Avatar Chat',
          endpoint: 'agents',
          agent_id: 'agent_broken_e2e',
          model: 'agent_broken_e2e',
          createdAt: '2026-12-04T08:00:00.000Z',
          updatedAt: '2026-12-04T08:00:00.000Z',
        }),
      });
    });
    await page.route(`**/api/messages/${convoId}*`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            messageId: 'msg-broken-agent-reply',
            conversationId: convoId,
            parentMessageId: '00000000-0000-0000-0000-000000000000',
            sender: 'Broken Avatar Agent',
            text: 'Agent fallback verified.',
            isCreatedByUser: false,
            endpoint: 'agents',
            model: 'agent_broken_e2e',
            createdAt: '2026-12-04T08:00:01.000Z',
          },
        ]),
      });
    });

    await page.goto(`/c/${convoId}`);
    await expect(page.getByText('Agent fallback verified.')).toBeVisible({ timeout: 20000 });

    const selectorBtn = page.getByTestId('model-selector-button');
    await expect(selectorBtn).toBeVisible();
    await expect.poll(() => selectorBtn.locator('img').count()).toBe(0);
    await expect(selectorBtn.locator('svg').first()).toBeVisible();

    const brokenImages = await page.evaluate(
      () =>
        Array.from(document.querySelectorAll('img')).filter(
          (img) => img.complete && img.naturalWidth === 0,
        ).length,
    );
    expect(brokenImages).toBe(0);
  });
});
