import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test } from '../fixtures';
import type { Page } from '@playwright/test';
import en from '../../../../client/src/locales/en/translation.json';
import {
  replyText,
  replyPrompt,
  messagesView,
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { deleteConversations, deleteMessagesByConversation } from '../db';

/**
 * Hands-free conversation: the microphone turns on by itself after the reply to a spoken message
 * was read aloud to its end, and at no other time. The devices and services the harness lacks are
 * stood in for: a generated tone for a voice, one answer for the transcriber, a recording for the
 * external voice, and the Web Speech API's two halves for the browser engines.
 */

type Speech = {
  /** Says these words into the open microphone, then goes quiet. */
  say: (words: string) => Promise<void>;
  /** Lets the browser voice finish what it is reading. */
  finish: () => void;
  reading: boolean;
  /** How many replies the global external audio element has finished playing. */
  heard: number;
};

declare global {
  interface Window {
    handsFree: Speech;
  }
}

type Engine = 'browser' | 'external';

const VOICE = 'E2E local voice';
const createdConversationIds: string[] = [];

test.afterAll(async () => {
  await deleteMessagesByConversation(createdConversationIds);
  await deleteConversations(createdConversationIds);
});

async function openChat(page: Page, engine: Engine, handsFree = true) {
  let transcript = '';
  await page.route('**/api/files/speech/config/get', (route) =>
    route.fulfill({ json: { sttExternal: true, ttsExternal: true } }),
  );
  await page.route('**/api/files/speech/tts/voices', (route) => route.fulfill({ json: [VOICE] }));
  await page.route('**/api/files/speech/stt', (route) =>
    route.fulfill({ json: { text: transcript } }),
  );
  await page.route('**/api/files/speech/tts', (route) =>
    route.fulfill({
      path: join(__dirname, 'tts-streaming.mp3'),
      contentType: 'audio/mpeg',
    }),
  );
  await page.addInitScript(
    ({ engine, handsFree, voice: name }) => {
      for (const [key, value] of Object.entries({
        engineSTT: engine,
        engineTTS: engine,
        voice: name,
        cacheTTS: false,
        speechToText: true,
        textToSpeech: true,
        autoTranscribeAudio: true,
        autoSendText: 0,
        automaticPlayback: true,
        handsFreeConversation: handsFree,
      })) {
        localStorage.setItem(key, JSON.stringify(value));
      }

      /* One voice in the room: the recorder and the waveform each open a capture of their own. */
      let voice: GainNode | undefined;
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: async () => {
          if (!voice) {
            const context = new AudioContext();
            const tone = context.createOscillator();
            voice = context.createGain();
            voice.gain.value = 0;
            tone.connect(voice);
            tone.start();
          }
          const capture = (voice.context as AudioContext).createMediaStreamDestination();
          voice.connect(capture);
          return capture.stream;
        },
      });

      type Result = { transcript: string; confidence: number }[] & { isFinal: boolean };
      let recognizer: Recognition | undefined;
      const listenWith = (next: Recognition | undefined) => {
        recognizer = next;
      };
      class Recognition extends EventTarget {
        onresult?: (event: { resultIndex: number; results: Result[] }) => void;
        onend?: () => void;
        start() {
          listenWith(this);
        }
        stop() {
          listenWith(undefined);
          queueMicrotask(() => this.onend?.());
        }
        abort() {
          this.stop();
        }
        hear(words: string, isFinal: boolean) {
          const result = Object.assign([{ transcript: words, confidence: 0.9 }], { isFinal });
          this.onresult?.({ resultIndex: 0, results: [result] });
        }
      }
      Object.assign(window, { SpeechRecognition: Recognition });

      class Utterance {
        voice: SpeechSynthesisVoice | null = null;
        onend?: () => void;
        onerror?: (event: { error: string }) => void;
        constructor(public text: string) {}
      }
      let utterance: Utterance | undefined;
      const settle = (report: (spoken: Utterance) => void) => {
        const spoken = utterance;
        utterance = undefined;
        window.handsFree.reading = false;
        if (spoken) {
          report(spoken);
        }
      };
      Object.assign(window, { SpeechSynthesisUtterance: Utterance });
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: Object.assign(new EventTarget(), {
          getVoices: () => [{ name, lang: 'en-US', localService: true, default: true }],
          speak: (next: Utterance) => {
            utterance = next;
            window.handsFree.reading = true;
          },
          cancel: () => settle((spoken) => spoken.onerror?.({ error: 'canceled' })),
        }),
      });

      window.handsFree = {
        reading: false,
        heard: 0,
        finish: () => settle((spoken) => spoken.onend?.()),
        say: async (words) => {
          recognizer?.hear(words, false);
          recognizer?.hear(words, true);
          if (voice) {
            voice.gain.value = 1;
            await new Promise((resolve) => setTimeout(resolve, 500));
            voice.gain.value = 0;
          }
        },
      };
      document.addEventListener(
        'ended',
        (event) => {
          if ((event.target as Element | null)?.id === 'global-audio') {
            window.handsFree.heard += 1;
          }
        },
        true,
      );
    },
    { engine, handsFree, voice: VOICE },
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

  let expectedReplies = 0;
  const composer = page.locator('form:has(#prompt-textarea)');
  const microphone = composer.getByRole('button', { name: en.com_ui_use_micrphone, exact: true });
  const stop = composer.getByRole('button', { name: en.com_ui_stop, exact: true });
  const reply = (label: string) => messagesView(page).getByText(replyText(label), { exact: true });
  return {
    microphone,
    turnedOnByItself: composer.getByText(en.com_ui_microphone_on_escape),
    speak: async () => {
      const label = `hands-free-${randomUUID().slice(0, 8)}`;
      transcript = replyPrompt(label);
      await expect(stop).toBeVisible();
      await page.evaluate((words) => window.handsFree.say(words), transcript);
      await expect(reply(label)).toBeVisible({ timeout: 20000 });
      const conversationId = new URL(page.url()).pathname.split('/c/')[1];
      createdConversationIds.push(conversationId);
    },
    type: async () => {
      const label = `typed-${randomUUID().slice(0, 8)}`;
      await sendMessageAndWaitForCompletion(page, replyPrompt(label));
      await expect(reply(label)).toBeVisible();
    },
    /** The external voice is a real recording in a real audio element, which ends by itself. */
    hearReply: async () => {
      if (engine === 'external') {
        expectedReplies += 1;
        await page.waitForFunction((count) => window.handsFree.heard >= count, expectedReplies);
        return;
      }
      await page.waitForFunction(() => window.handsFree.reading);
      await page.evaluate(() => window.handsFree.finish());
    },
  };
}

/** Longer than the pause between the end of a reply and the microphone turning on. */
const SETTLE_MS = 1500;

for (const [engine, scenario] of [
  ['external', '@scenario:hands-free-external'],
  ['browser', '@scenario:hands-free-browser'],
] as const) {
  test(`the microphone turns on again after the reply to a spoken message, until Escape, with the ${engine} engines ${scenario}`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const chat = await openChat(page, engine);
    await chat.microphone.click();
    await chat.speak();
    await expect(chat.microphone).toBeVisible();
    await chat.hearReply();
    await expect(chat.turnedOnByItself).toBeAttached();

    await chat.speak();
    await chat.hearReply();
    await expect(chat.turnedOnByItself).toBeAttached();

    await page.keyboard.press('Escape');
    await expect(chat.microphone).toBeVisible();

    await chat.type();
    await chat.hearReply();
    await page.waitForTimeout(SETTLE_MS);
    await expect(chat.microphone).toBeVisible();
  });
}

test('the microphone stays off after a spoken message while the switch is off @scenario:hands-free-off', async ({
  page,
}) => {
  const chat = await openChat(page, 'external', false);
  await chat.microphone.click();
  await chat.speak();
  await chat.hearReply();
  await page.waitForTimeout(SETTLE_MS);
  await expect(chat.microphone).toBeVisible();
});

test('the microphone stays off while a passage is being replied to @scenario:hands-free-reply', async ({
  page,
}) => {
  const chat = await openChat(page, 'browser');
  await chat.microphone.click();
  await chat.speak();
  const line = messagesView(page).getByText('E2E reply').last();
  await line.click({ clickCount: 3 });
  await page.getByRole('button', { name: en.com_ui_quote, exact: true }).click();
  const field = page.getByRole('textbox', { name: en.com_ui_quote_reply_placeholder });
  await field.fill('about this');
  await chat.hearReply();
  await page.waitForTimeout(SETTLE_MS);
  await expect(chat.microphone).toBeVisible();
  await expect(field).toHaveValue('about this');
});
