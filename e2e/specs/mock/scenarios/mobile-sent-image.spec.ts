import sharp from 'sharp';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  sendMessage,
  uniqueName,
  messagesView,
  selectMockEndpoint,
} from '../helpers';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true };
const DESKTOP = { viewport: { width: 1280, height: 800 } };

/** Last chunk streamed by the fake model's slow replies. */
const LAST_CHUNK = 'chunk-159';

type Sample = { width: number; height: number; src: string; drawn: boolean };

/**
 * A portrait photo as a phone's camera stores it: 12 megapixels, lying on its side, with the
 * rotation in its EXIF data. The browser scales it down before the upload.
 */
const photo = () =>
  sharp({ create: { width: 4032, height: 3024, channels: 3, background: '#2563eb' } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

async function attachPhoto(page: Page): Promise<void> {
  const name = `${uniqueName('photo')}.jpg`;
  const buffer = await photo();
  await page.getByRole('button', { name: 'Attach and tools', exact: true }).click();
  const source = page
    .getByRole('dialog', { name: 'Attach and tools', exact: true })
    .getByRole('button', { name: /^(From local computer|Upload to provider)$/ });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), source.click()]);
  const upload = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.startsWith('/api/files'),
  );
  await chooser.setFiles({ name, mimeType: 'image/jpeg', buffer });
  expect((await upload).ok()).toBe(true);
}

/** Holds back every stored image, as a slow connection does, until the returned release runs. */
async function holdImages(page: Page): Promise<() => void> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/images/**', async (route) => {
    await gate;
    await route.continue().catch(() => undefined);
  });
  return release;
}

const frames = (page: Page) =>
  messagesView(page).getByTestId('message-attachments').getByRole('button');

const measure = (page: Page, index = 0): Promise<Sample> =>
  frames(page)
    .nth(index)
    .evaluate((frame) => {
      const { width, height } = frame.getBoundingClientRect();
      const image = frame.querySelector('img');
      return {
        width: Math.round(width),
        height: Math.round(height),
        src: image?.src ?? '',
        drawn: image != null && image.complete && image.naturalWidth > 0,
      };
    });

/** Records the first sent image on every frame, from the one that draws it. */
async function record(page: Page): Promise<() => Promise<Sample[]>> {
  const samples = await page.evaluateHandle(() => {
    const seen: Array<{ width: number; height: number; src: string; drawn: boolean }> = [];
    const step = () => {
      const frame = document.querySelector('[data-testid="message-attachments"] button');
      const image = frame?.querySelector('img');
      if (frame && image) {
        const { width, height } = frame.getBoundingClientRect();
        seen.push({
          width: Math.round(width),
          height: Math.round(height),
          src: image.src,
          drawn: image.complete && image.naturalWidth > 0,
        });
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    return seen;
  });
  return () => samples.jsonValue();
}

const settled = (page: Page) =>
  expect(page.getByTestId('stop-generation-button')).toBeHidden({ timeout: 30000 });

/** Sends a photo and checks that it is on screen, in one place, from then until after the reply. */
async function expectShownThroughout(page: Page): Promise<void> {
  const samples = await record(page);
  expect((await sendMessage(page, `E2E_SLOW_REPLY:${uniqueName('image')}`)).ok()).toBe(true);

  await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('stop-generation-button')).toBeVisible();
  const live = await measure(page);
  expect(live.drawn).toBe(true);
  expect(live.width).toBeGreaterThan(200);
  expect(live.height).toBeGreaterThan(live.width);

  await expect(messagesView(page).getByText(LAST_CHUNK)).toBeVisible({ timeout: 30000 });
  await settled(page);
  expect(await measure(page)).toEqual(live);

  const seen = await samples();
  expect(new Set(seen.map(({ width, height }) => `${width}x${height}`)).size).toBe(1);
  expect(new Set(seen.map(({ src }) => src)).size).toBe(1);
  /** The first frames may still be decoding the picture; once drawn it stays drawn. */
  const first = seen.findIndex(({ drawn }) => drawn);
  expect(seen.slice(first).every(({ drawn }) => drawn)).toBe(true);
}

test.describe('an image sent on a desktop', () => {
  test.use(DESKTOP);

  test('shows in an existing chat from the moment it is sent until after the reply ends @scenario:desktop-sent-image-shows-at-once', async ({
    page,
  }) => {
    test.setTimeout(90000);
    const release = await holdImages(page);
    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      expect((await sendMessage(page, uniqueName('hello'))).ok()).toBe(true);
      await expect(messagesView(page).getByText('E2E mock reply: pong')).toBeVisible();
      await settled(page);
      await attachPhoto(page);
      await expectShownThroughout(page);
    } finally {
      release();
    }
  });
});

test.describe('an image sent from a phone', () => {
  test.use(PHONE);

  test('shows from the moment it is sent until after the reply ends @scenario:mobile-sent-image-shows-at-once', async ({
    page,
  }) => {
    test.setTimeout(90000);
    const release = await holdImages(page);
    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      await attachPhoto(page);
      await expectShownThroughout(page);
    } finally {
      release();
    }
  });

  test('comes from the server, in the same place, when the browser has dropped its copy @scenario:mobile-sent-image-copy-dropped', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.addInitScript(() => {
      const create = URL.createObjectURL.bind(URL);
      const urls: string[] = [];
      URL.createObjectURL = (source: Blob) => {
        const url = create(source);
        urls.push(url);
        return url;
      };
      addEventListener('drop-copies', () => urls.forEach((url) => URL.revokeObjectURL(url)));
    });
    const release = await holdImages(page);
    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      await attachPhoto(page);
      await page.evaluate(() => dispatchEvent(new Event('drop-copies')));
      expect((await sendMessage(page, `E2E_SLOW_REPLY:${uniqueName('dropped')}`)).ok()).toBe(true);
      await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 15000 });
      const waiting = await measure(page);
      expect(waiting.src).toContain('/images/');
      expect(waiting.width).toBeGreaterThan(200);

      release();
      await expect.poll(async () => (await measure(page)).drawn).toBe(true);
      await expect(page.getByTestId('stop-generation-button')).toBeVisible();
      expect(await measure(page)).toEqual({ ...waiting, drawn: true });
    } finally {
      release();
    }
  });

  test('keeps its place while the picture loads after a reload during the reply @scenario:mobile-sent-image-reload', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await attachPhoto(page);
    expect((await sendMessage(page, `E2E_SLOW_REPLY:${uniqueName('reload')}`)).ok()).toBe(true);
    await expect(messagesView(page).getByText('chunk-010')).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}(\?|$)/);
    const sent = await measure(page);

    const release = await holdImages(page);
    try {
      await page.reload();
      await expect(frames(page)).toHaveCount(1, { timeout: 20000 });
      const waiting = await measure(page);
      expect(waiting.drawn).toBe(false);
      expect(waiting.width).toBeGreaterThan(200);

      release();
      await expect.poll(async () => (await measure(page)).drawn).toBe(true);
      const loaded = await measure(page);
      expect([loaded.width, loaded.height]).toEqual([waiting.width, waiting.height]);
      expect([loaded.width, loaded.height]).toEqual([sent.width, sent.height]);
      await settled(page);
      expect(await measure(page)).toEqual(loaded);
    } finally {
      release();
    }
  });

  test('shows several images on a message queued behind a running reply @scenario:mobile-queued-images', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const release = await holdImages(page);
    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      expect((await sendMessage(page, `E2E_SLOW_REPLY:${uniqueName('first')}`)).ok()).toBe(true);
      await expect(messagesView(page).getByText('chunk-005')).toBeVisible({ timeout: 15000 });
      await attachPhoto(page);
      await attachPhoto(page);
      const input = page.getByRole('textbox', { name: 'Message input' });
      await input.fill(`E2E_SLOW_REPLY:${uniqueName('queued')}`);
      await page.getByTestId('during-run-send-button').click();

      await expect(frames(page)).toHaveCount(2, { timeout: 30000 });
      await expect(page.getByTestId('stop-generation-button')).toBeVisible();
      for (const index of [0, 1]) {
        await expect.poll(async () => (await measure(page, index)).drawn).toBe(true);
        expect((await measure(page, index)).width).toBeGreaterThan(200);
      }
    } finally {
      release();
    }
  });
});
