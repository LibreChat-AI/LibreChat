import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

/**
 * A hidden iframe once loaded an mp3 on every page load as an autoplay unlock. It unlocked
 * nothing for the page, and browsers that treat an audio document in a frame as a download
 * (Firefox, Chrome with "Ask where to save each file") offered to save the file on every refresh.
 */
const AUDIO_FILE = /\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i;

test('loading the app fetches no audio file @scenario:load-fetches-no-audio-file', async ({
  page,
}) => {
  const audio: string[] = [];
  page.on('request', (request) => {
    if (AUDIO_FILE.test(new URL(request.url()).pathname)) {
      audio.push(request.url());
    }
  });
  page.on('response', (response) => {
    if (response.headers()['content-type']?.startsWith('audio/')) {
      audio.push(response.url());
    }
  });

  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
    timeout: 15000,
  });

  expect(audio).toEqual([]);
});
