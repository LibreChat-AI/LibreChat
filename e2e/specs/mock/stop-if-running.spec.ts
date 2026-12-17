import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { stopIfRunning } from './helpers';

const stopButton = (page: Page) => page.getByRole('button', { name: 'Stop generating' });

/** Runs `change` in the page as soon as the helper has seen the button, before it can click. */
function afterCheck(page: Page, change: () => void) {
  const getByRole = page.getByRole.bind(page);
  page.getByRole = (...args) => {
    const locator = getByRole(...args);
    const isVisible = locator.isVisible.bind(locator);
    let seen = false;
    locator.isVisible = async () => {
      const visible = await isVisible();
      if (visible && !seen) {
        seen = true;
        await page.evaluate(change);
      }
      return visible;
    };
    return locator;
  };
}

test.describe('stopIfRunning', () => {
  test('reports that nothing was running', async ({ page }) => {
    await page.setContent('<button>Send message</button>');
    expect(await stopIfRunning(page)).toBe(false);
  });

  test('stops a running turn', async ({ page }) => {
    await page.setContent('<button onclick="this.remove()">Stop generating</button>');
    expect(await stopIfRunning(page)).toBe(true);
    await expect(stopButton(page)).toHaveCount(0);
  });

  test('accepts a turn that ends between the check and the click', async ({ page }) => {
    test.setTimeout(20_000);
    await page.setContent('<button>Stop generating</button>');
    afterCheck(page, () => document.querySelector('button')?.remove());
    expect(await stopIfRunning(page)).toBe(true);
  });

  test('fails when the button stays but cannot be clicked', async ({ page }) => {
    await page.setContent('<button disabled>Stop generating</button>');
    await expect(stopIfRunning(page)).rejects.toThrow(/locator\.click: Timeout 5000ms exceeded/);
  });

  test('fails when the turn does not stop', async ({ page }) => {
    await page.setContent('<button>Stop generating</button>');
    await expect(stopIfRunning(page)).rejects.toThrow(/toBeHidden/);
  });
});
