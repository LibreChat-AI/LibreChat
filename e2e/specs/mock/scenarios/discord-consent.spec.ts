import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { appURL } from '../../../setup/authenticate';
import { expect, test } from '../fixtures';

const ticket = 'discord.' + 'x'.repeat(43);
const revision = '4c5f9871-563f-465a-9630-e9c9b5b4b1f1';
const label = 'Verification code ABCD0123';
const authorize =
  'https://discord.com/oauth2/authorize?client_id=123456789012345678&response_type=code&scope=identify&state=' +
  's'.repeat(43) +
  '&code_challenge=' +
  'c'.repeat(43) +
  '&code_challenge_method=S256';
const shot = (name: string) =>
  process.env.E2E_CHANNEL_VISUAL_PREFIX
    ? { path: `${process.env.E2E_CHANNEL_VISUAL_PREFIX}-${name}.png` }
    : undefined;

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(result.violations.map((violation) => violation.id)).toEqual([]);
}

// Scenario ids are written out so tooling that searches for a literal id finds them.
for (const viewport of [
  {
    name: 'desktop',
    width: 1280,
    height: 860,
    redirect: '@scenario:discord-link-oauth-redirect-desktop',
    result: '@scenario:discord-link-result-desktop',
    pin: '@scenario:discord-link-modal-pin-desktop',
  },
  {
    name: 'mobile',
    width: 390,
    height: 844,
    redirect: '@scenario:discord-link-oauth-redirect-mobile',
    result: '@scenario:discord-link-result-mobile',
    pin: '@scenario:discord-link-modal-pin-mobile',
  },
]) {
  test.describe(viewport.name, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test(`consent shows where the link applies and hands off to Discord OAuth ${viewport.redirect}`, async ({
      page,
      baseURL,
    }) => {
      if (!baseURL) throw new Error('Public app URL required');
      let state = 'pending';
      await page.route('**/api/channels/links/**', async (route) => {
        const request = route.request();
        expect(request.postDataJSON().ticket).toBe(ticket);
        const accept = new URL(request.url()).pathname.endsWith('/accept');
        if (accept) {
          expect(request.postDataJSON().revision).toBe(revision);
          state = 'accepted';
        }
        await route.fulfill({
          json: {
            ok: true,
            value: {
              provider: 'discord',
              accountLabel: label,
              state,
              revision,
              expiresAtMs: Date.now() + 60000,
              scopeType: 'channel',
              authMode: 'oauth',
              workspaceName: 'Example Guild',
              channelName: 'support',
              actorHandle: 'sam_01',
              ...(accept && { nextStep: 'oauth_redirect', redirectUrl: authorize }),
            },
          },
        });
      });
      let discord: string | undefined;
      await page.route('https://discord.com/**', async (route) => {
        discord = route.request().url();
        await route.fulfill({ contentType: 'text/html', body: '<title>Discord</title>' });
      });
      await page.goto(appURL(baseURL, 'channels/link') + '#' + ticket);
      await expect(page.getByText(label)).toBeVisible();
      expect(page.url()).not.toContain(ticket);
      await expect(page.getByText('Example Guild / #support')).toBeVisible();
      await expect(page.getByText('sam_01')).toBeVisible();
      await expect(page.getByText('Verify with Discord')).toBeVisible();
      await expect(page.getByText(/select Confirm account|run \/link here/)).toHaveCount(0);
      await axe(page);
      const preview = shot(`preview-${viewport.name}`);
      if (preview) await page.screenshot(preview);
      await page.getByRole('button', { name: 'Verify and link', exact: true }).click();
      await page.waitForURL((url) => url.hostname === 'discord.com');
      expect(discord).toBe(authorize);
    });

    test(`modal mode names the asking account and shows the code after approval ${viewport.pin}`, async ({
      page,
      baseURL,
    }) => {
      if (!baseURL) throw new Error('Public app URL required');
      const pin = 'K7QF2M';
      let state = 'pending';
      await page.route('**/api/channels/links/**', async (route) => {
        const request = route.request();
        expect(request.postDataJSON().ticket).toBe(ticket);
        if (new URL(request.url()).pathname.endsWith('/accept')) {
          expect(request.postDataJSON().revision).toBe(revision);
          state = 'accepted';
        }
        await route.fulfill({
          json: {
            ok: true,
            value: {
              provider: 'discord',
              accountLabel: 'Sam Owner',
              state,
              revision,
              expiresAtMs: Date.now() + 60000,
              scopeType: 'channel',
              authMode: 'modal_pin',
              workspaceName: 'Example Guild',
              channelName: 'support',
              actorHandle: 'sam_01',
              ...(state === 'accepted' && { nextStep: 'modal_pin', pin }),
            },
          },
        });
      });
      let left = false;
      await page.route('https://discord.com/**', async (route) => {
        left = true;
        await route.abort();
      });
      await page.goto(appURL(baseURL, 'channels/link') + '#' + ticket);
      await expect(page.getByText('Sam Owner')).toBeVisible();
      await expect(page.getByText('@sam_01')).toBeVisible();
      await expect(page.getByText('Example Guild / #support')).toBeVisible();
      await expect(
        page.getByText(
          'Continue only if this is your own Discord account, since messages in this channel act as you.',
        ),
      ).toBeVisible();
      await expect(page.getByText(pin)).toHaveCount(0);
      await axe(page);
      const pending = shot(`modal-pending-${viewport.name}`);
      if (pending) await page.screenshot(pending);
      await page.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Linking code' })).toBeVisible();
      const code = page.getByRole('status');
      await expect(code).toContainText(pin);
      await expect(code).toContainText(
        'Return to Discord and select 2. Enter code, then type this code.',
      );
      await expect(page.getByRole('button', { name: 'Copy code' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
      expect(left).toBe(false);
      expect(new URL(page.url()).pathname).toMatch(/\/channels\/link$/);
      await axe(page);
      const shown = shot(`modal-code-${viewport.name}`);
      if (shown) await page.screenshot(shown);
    });

    test(`the link result explains success and an account mismatch ${viewport.result}`, async ({
      page,
      baseURL,
    }) => {
      if (!baseURL) throw new Error('Public app URL required');
      await page.goto(appURL(baseURL, 'channels/link/result') + '?provider=discord&result=linked');
      const linked = page.getByRole('heading', { name: 'Discord account linked' });
      await expect(linked).toBeFocused();
      await expect(page.getByRole('status')).toHaveText('Return to Discord and try /ask.');
      await axe(page);
      const success = shot(`result-linked-${viewport.name}`);
      if (success) await page.screenshot(success);
      await page.goto(
        appURL(baseURL, 'channels/link/result') + '?provider=discord&error=identity_mismatch',
      );
      await expect(page.getByRole('heading', { name: 'Discord account not linked' })).toBeFocused();
      await expect(page.locator('main section').getByRole('alert')).toContainText(
        'Switch to the Discord account that ran /link, then run /link again.',
      );
      await expect(page.getByRole('link', { name: 'Go to LibreChat' })).toBeVisible();
      await axe(page);
      const mismatch = shot(`result-mismatch-${viewport.name}`);
      if (mismatch) await page.screenshot(mismatch);
    });
  });
}
