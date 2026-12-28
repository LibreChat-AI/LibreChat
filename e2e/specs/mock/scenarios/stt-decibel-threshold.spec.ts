import { expect, test } from '../fixtures';
import type { Page } from '@playwright/test';
import en from '../../../../client/src/locales/en/translation.json';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

/**
 * The decibel sensitivity of external dictation becomes the floor of the analyser that stops a
 * take after silence, and only a real analyser shows which floors the browser accepts.
 * `getUserMedia` hands the page a generated tone and the upload is answered in the page.
 */

const TRANSCRIPT = 'dictated past the sensitivity floor';

async function openComposer(page: Page, decibelValue: number) {
  await page.route('**/api/files/speech/config/get', (route) =>
    route.fulfill({ json: { sttExternal: true, engineSTT: 'external', speechToText: true } }),
  );
  await page.route('**/api/files/speech/stt', (route) =>
    route.fulfill({ json: { text: TRANSCRIPT } }),
  );
  await page.addInitScript((threshold) => {
    for (const [key, value] of Object.entries({
      engineSTT: 'external',
      speechToText: true,
      autoTranscribeAudio: true,
      autoSendText: -1,
      decibelValue: threshold,
    })) {
      localStorage.setItem(key, JSON.stringify(value));
    }
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => {
        const context = new AudioContext();
        const output = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.connect(output);
        tone.start();
        return output.stream;
      },
    });
  }, decibelValue);
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
}

const composer = (page: Page) => page.locator('form:has(#prompt-textarea)');

test('a take records with the sensitivity at its -30 dB maximum @scenario:external-stt-records-at-maximum-sensitivity', async ({
  page,
}) => {
  await openComposer(page, -30);

  await composer(page).getByRole('button', { name: en.com_ui_use_micrphone, exact: true }).click();
  await composer(page).getByRole('button', { name: en.com_ui_stop, exact: true }).click();

  await expect(page.getByTestId('text-input')).toHaveValue(TRANSCRIPT);
});

test('a sensitivity typed into the number field is stored @scenario:speech-decibel-typed-value', async ({
  page,
}) => {
  await openComposer(page, -45);
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: en.com_nav_settings }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: en.com_nav_setting_speech, exact: true }).click();
  const field = dialog.getByRole('spinbutton', { name: en.com_nav_db_sensitivity });

  await field.selectText();
  await field.pressSequentially('-50');
  await field.blur();

  await expect(field).toHaveValue('-50');
  await expect(dialog.getByRole('slider', { name: en.com_nav_db_sensitivity })).toHaveAttribute(
    'aria-valuenow',
    '-50',
  );
  expect(await page.evaluate(() => localStorage.getItem('decibelValue'))).toBe('-50');
});
