import { logger } from '@librechat/data-schemas';
import { PassThrough, Readable } from 'node:stream';
import { ContentTypes } from 'librechat-data-provider';
import timers, { setTimeout as delay } from 'node:timers/promises';
import type { TMessage } from 'librechat-data-provider';
import type { Response } from 'express';
import type { SpeechMessageCache } from './speech';
import {
  streamSpeech,
  capSpeechInput,
  streamSpeechChunks,
  getPublicTTSSettings,
  getSpeechMessageCacheKey,
  prepareOpenAITTSRequest,
  prepareLocalAITTSRequest,
  createSpeechChunkProcessor,
  DEFAULT_TTS_MAX_INPUT_CHARS,
  DEFAULT_TTS_PREFETCH_CHUNKS,
  prepareElevenLabsTTSRequest,
  prepareAzureOpenAITTSRequest,
} from './speech';
import {
  isClientDisconnect,
  isPrefetchCancel,
  ClientDisconnectedError,
  OpenIDReauthRequiredError,
} from '~/utils';

const messageId = 'message-id';

function setup(stored: TMessage | null = null, maxInputChars?: number) {
  const entries = new Map<string, Parameters<SpeechMessageCache['set']>[1]>();
  const cache = {
    get: jest.fn(async (key: string) => entries.get(key)),
    set: jest.fn((key: string, value: Parameters<SpeechMessageCache['set']>[1]) =>
      entries.set(key, value),
    ),
  };
  const getMessage = jest.fn(async () => stored);
  const processChunks = createSpeechChunkProcessor({
    user: 'user-id',
    messageId,
    cache,
    getMessage,
    maxInputChars,
  });
  return { cache, getMessage, processChunks };
}

describe('createSpeechChunkProcessor', () => {
  it('requires a message id', () => {
    expect(() =>
      createSpeechChunkProcessor({
        user: 'user-id',
        cache: { get: jest.fn(), set: jest.fn() },
        getMessage: jest.fn(),
      }),
    ).toThrow('Message ID is required');
  });

  it('returns no chunks while the message is not found', async () => {
    const { cache, getMessage, processChunks } = setup();

    expect(await processChunks()).toEqual([]);
    expect(cache.get).toHaveBeenCalledWith(getSpeechMessageCacheKey('user-id', messageId));
    expect(getMessage).toHaveBeenCalledWith({ user: 'user-id', messageId });
  });

  it('rejects legacy cached text and isolates new cached text by user', async () => {
    const { cache } = setup();
    cache.set(messageId, { text: 'Legacy private reply', complete: true });
    const getMessage = jest.fn(async ({ user }: { user: string }) =>
      user === 'owner' ? ({ text: 'Owner reply' } as TMessage) : null,
    );
    const owner = createSpeechChunkProcessor({ user: 'owner', messageId, cache, getMessage });
    const viewer = createSpeechChunkProcessor({ user: 'viewer', messageId, cache, getMessage });

    expect(await owner()).toEqual([{ text: 'Owner reply', isFinished: true }]);
    expect(await viewer()).toEqual([]);
    expect(getMessage).toHaveBeenCalledWith({ user: 'viewer', messageId });
  });

  it('gives up after the message stays missing', async () => {
    const { processChunks } = setup();

    for (let i = 0; i < 6; i++) {
      await processChunks();
    }

    expect(await processChunks()).toBe('Message not found after 6 attempts');
  });

  it('reads one sentence in place of a drawing, and caps what is read, not what is stored', async () => {
    const block = '```visual\n{"kind":"bar","title":"Costs","summary":"Hosting costs most."}\n```';
    const text = `Look:\n\n${block}\n\nDone.`;
    const { processChunks } = setup(
      { messageId, text: '', content: [{ type: ContentTypes.TEXT, text }] } as TMessage,
      40,
    );

    expect(await processChunks()).toEqual([
      { text: 'Look:\n\nHosting costs most.\n\nDone.', isFinished: true },
    ]);
  });

  it('splits an incomplete message at its last separator', async () => {
    const { cache, processChunks } = setup();
    cache.get.mockResolvedValueOnce({
      text: 'This is a long message. It should be split into chunks. Lol hi mom',
      complete: false,
    });

    expect(await processChunks()).toEqual([
      { text: 'This is a long message. It should be split into chunks.', isFinished: false },
    ]);
  });

  it('finishes a message that reaches the cap exactly', async () => {
    const { cache, processChunks } = setup(null, 10);
    cache.get.mockResolvedValueOnce({ text: 'Ten chars.', complete: false });

    expect(await processChunks()).toEqual([{ text: 'Ten chars.', isFinished: true }]);
  });

  it('stops a message longer than the cap at the cap', async () => {
    const { cache, processChunks } = setup(null, 10);
    cache.get.mockResolvedValueOnce({ text: 'Twelve chars and then some more', complete: false });

    expect(await processChunks()).toEqual([{ text: 'Twelve cha', isFinished: true }]);
  });

  it('sends an incomplete message without separators whole', async () => {
    const text = 'This is a long message without separators hello there my friend';
    const { cache, processChunks } = setup();
    cache.get.mockResolvedValueOnce({ text, complete: false });

    expect(await processChunks()).toEqual([{ text, isFinished: false }]);
  });

  it('finishes with the remaining text of a complete message', async () => {
    const text = 'This is a finished message.';
    const { cache, processChunks } = setup();
    cache.get.mockResolvedValueOnce({ text, complete: true });

    expect(await processChunks()).toEqual([{ text, isFinished: true }]);
    expect(await processChunks()).toEqual([]);
  });

  it('gives up after the message stops changing', async () => {
    const { cache, processChunks } = setup();
    cache.get.mockResolvedValue({ text: 'This message does not change.', complete: false });

    for (let i = 0; i < 11; i++) {
      await processChunks();
    }

    expect(await processChunks()).toBe('No change in message after 10 attempts');
  });

  it('treats a cached string as incomplete', async () => {
    const text = 'This is a message as a string.';
    const { cache, processChunks } = setup();
    cache.get.mockResolvedValueOnce(text);

    expect(await processChunks()).toEqual([{ text, isFinished: false }]);
  });

  /** An aborted turn persists `text` with its reasoning alongside the content parts. */
  it('never speaks the reasoning of a stored message', async () => {
    const { processChunks } = setup({
      messageId,
      text: 'Let me work this out. The answer is 4.',
      content: [
        { type: ContentTypes.THINK, think: 'Let me work this out.' },
        { type: ContentTypes.TEXT, text: 'The answer is 4.' },
      ],
    } as TMessage);

    expect(await processChunks()).toEqual([{ text: 'The answer is 4.', isFinished: true }]);
  });
});

describe('capSpeechInput', () => {
  it('keeps text within the default cap whole', () => {
    const text = 'a'.repeat(DEFAULT_TTS_MAX_INPUT_CHARS);
    expect(capSpeechInput(text)).toBe(text);
  });

  it.each([['a', 'b'], { length: 5 }, 42, undefined])(
    'treats a non-text body (%j) as empty',
    (input) => {
      expect(capSpeechInput(input)).toBe('');
    },
  );

  it('reads text over the configured cap only up to the cap, saying so without the text', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      expect(capSpeechInput('a'.repeat(11), { maxInputChars: 10 })).toBe('a'.repeat(10));
      expect(warn).toHaveBeenCalledWith(
        '[TTS] Text of 11 characters exceeds speech.tts.maxInputChars (10); reading the first 10',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('stays quiet for text within the cap', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      capSpeechInput('a'.repeat(10), { maxInputChars: 10 });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('createSpeechChunkProcessor at the cap', () => {
  it('warns once when a message is longer than the cap', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const { cache, processChunks } = setup(null, 10);
    cache.get.mockResolvedValue({ text: 'b'.repeat(25), complete: false });
    try {
      await processChunks();
      await processChunks();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[TTS] Text of 25 characters exceeds speech.tts.maxInputChars (10); reading the first 10',
      );
    } finally {
      warn.mockRestore();
    }
  });
});

/** A response that keeps the audio written into it; its headers go out with the first audio. */
function listener() {
  const res = Object.assign(new PassThrough(), { status: jest.fn(), audio: '' });
  res.status.mockReturnValue(res);
  res.on('data', (chunk: Buffer) => (res.audio += chunk.toString()));
  Object.defineProperty(res, 'headersSent', { get: () => res.audio.length > 0 });
  return { res, http: res as unknown as Response };
}

/**
 * The real chunk processor over a controlled message: a string is a reply still being written,
 * `{ text, complete }` a finished one, and nothing stored a reply not saved yet. `onRead` runs as
 * each read of the message starts.
 */
function message(stored?: Parameters<SpeechMessageCache['set']>[1], onRead?: () => void) {
  const { cache, processChunks } = setup();
  if (stored !== undefined) {
    cache.set(getSpeechMessageCacheKey('user-id', messageId), stored);
  }
  const read = cache.get.getMockImplementation();
  cache.get.mockImplementation(async (key: string) => {
    onRead?.();
    return read?.(key);
  });
  return { poll: processChunks, reads: cache.get };
}

/** A provider that answers each text with its own audio. */
const speaker = () => jest.fn(async (text: string) => Readable.from([`<${text}>`]));

describe('streamSpeech', () => {
  it('speaks each chunk in order and ends the response with the last one', async () => {
    const { res, http } = listener();
    const synthesize = speaker();
    const { poll } = message('The first sentence is spoken. And the rest');

    await streamSpeech({ res: http, poll, signal: new AbortController().signal, synthesize });

    expect(synthesize.mock.calls).toEqual([['The first sentence is spoken.'], ['And the rest']]);
    expect(res.audio).toBe('<The first sentence is spoken.><And the rest>');
    expect(res.writableEnded).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('ends without speech when the answer is only a drawing that has no words', async () => {
    const { res, http } = listener();
    const synthesize = speaker();
    const text =
      '```visual\n{"kind":"bar","x":["Mail"],"series":[{"name":"2026","values":[3]}]}\n```';
    const { poll, reads } = message({ text, complete: true });

    await streamSpeech({ res: http, poll, signal: new AbortController().signal, synthesize });

    expect(reads).toHaveBeenCalledTimes(1);
    expect(synthesize).not.toHaveBeenCalled();
    expect(res.writableEnded).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('reads nothing and asks for no speech once the client already left', async () => {
    const { res, http } = listener();
    const synthesize = speaker();
    const { poll, reads } = message({ text: 'Nobody hears this.', complete: true });

    await streamSpeech({ res: http, poll, signal: AbortSignal.abort(), synthesize });

    expect(reads).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('stops waiting for new text and reads no more once the client leaves', async () => {
    const { http } = listener();
    const left = new AbortController();
    const synthesize = speaker();
    /** The reply is not saved yet, so playback waits for it; the client leaves meanwhile. */
    const { poll, reads } = message(undefined, () => setImmediate(() => left.abort()));

    const spoken = streamSpeech({ res: http, poll, signal: left.signal, synthesize });
    const outcome = await Promise.race([
      spoken.then(() => 'stopped'),
      delay(1000).then(() => 'still waiting'),
    ]);

    expect(outcome).toBe('stopped');
    expect(reads).toHaveBeenCalledTimes(1);
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('asks for no speech for text read after the client left', async () => {
    const { http } = listener();
    const left = new AbortController();
    const synthesize = speaker();
    const { poll, reads } = message({ text: 'Read as the client left.', complete: true }, () =>
      left.abort(),
    );

    await streamSpeech({ res: http, poll, signal: left.signal, synthesize });

    expect(reads).toHaveBeenCalledTimes(1);
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('answers 500 once the message stays missing', async () => {
    const { res, http } = listener();
    const synthesize = speaker();
    const { poll, reads } = message();
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    /** The polling waits resolve at once; the test needs the six reads, not the seconds between them. */
    const wait = jest.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
    try {
      /** Six reads find nothing, each after a polling wait, before playback gives up. */
      await streamSpeech({ res: http, poll, signal: new AbortController().signal, synthesize });

      expect(reads).toHaveBeenCalledTimes(6);
      expect(synthesize).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.writableEnded).toBe(true);
      expect(error).toHaveBeenCalledWith(
        'Error processing audio stream updates: Message not found after 6 attempts',
      );
    } finally {
      wait.mockRestore();
      error.mockRestore();
    }
  }, 20_000);

  it('answers 500 when the provider fails before any audio, logging the length but not the text', async () => {
    const { res, http } = listener();
    const { poll } = message({ text: 'Private words.', complete: true });
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    try {
      await streamSpeech({
        res: http,
        poll,
        signal: new AbortController().signal,
        synthesize: () => Promise.reject(new Error('provider unavailable')),
      });

      expect(res.status).toHaveBeenCalledWith(500);
      const logged = error.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logged).toContain('of 14 characters');
      expect(logged).not.toContain('Private words.');
    } finally {
      error.mockRestore();
    }
  });

  it('keeps the audio already sent when a later chunk fails', async () => {
    const { res, http } = listener();
    const { poll } = message('The first sentence is spoken. And the rest');
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    try {
      await streamSpeech({
        res: http,
        poll,
        signal: new AbortController().signal,
        synthesize: (text) =>
          text === 'And the rest'
            ? Promise.reject(new Error('provider unavailable'))
            : speaker()(text),
      });

      expect(res.audio).toBe('<The first sentence is spoken.>');
      expect(res.status).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('getPublicTTSSettings', () => {
  it('does not enable external TTS when only prefetchChunks is configured without a provider', () => {
    expect(getPublicTTSSettings({ prefetchChunks: 2 })).toEqual({
      ttsExternal: false,
      cacheMaxEntries: undefined,
    });
  });

  it('keeps external TTS enabled when prefetchChunks is configured alongside a provider', () => {
    expect(
      getPublicTTSSettings({
        prefetchChunks: 2,
        openai: { apiKey: 'sk-test', model: 'tts-1', voices: ['alloy'] },
      }),
    ).toEqual({
      ttsExternal: true,
      cacheMaxEntries: undefined,
    });
  });
});

describe('streamSpeechChunks', () => {
  const makeChunks = (texts: string[]) =>
    texts.map((text, index) => ({ text, isFinished: index === texts.length - 1 }));

  it('bounds concurrency to prefetchChunks and streams audio in chunk order even when later chunks finish first', async () => {
    const { res, http } = listener();
    const gates = new Map<string, ReturnType<typeof deferred<Readable>>>();
    let inFlight = 0;
    let maxInFlight = 0;
    const requested: string[] = [];

    const synthesize = jest.fn((text: string) => {
      requested.push(text);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = deferred<Readable>();
      gates.set(text, gate);
      return gate.promise;
    });

    const run = streamSpeechChunks({
      res: http,
      chunks: makeChunks(['c1', 'c2', 'c3', 'c4', 'c5']),
      signal: new AbortController().signal,
      prefetchChunks: 2,
      synthesize,
    });

    /** Only the initial window of 2 chunks is in flight. */
    expect(requested).toEqual(['c1', 'c2']);
    expect(maxInFlight).toBe(2);

    /** c2 resolves before c1; nothing is written until c1 resolves. */
    const s2 = new PassThrough();
    s2.end('<c2>');
    gates.get('c2')!.resolve(s2);
    await new Promise((r) => setImmediate(r));
    expect(res.audio).toBe('');
    expect(requested).toEqual(['c1', 'c2']);

    /** Resolve c1; once c1 finishes piping, c3 starts (and c2 already resolved so c4 starts after c2). */
    const s1 = new PassThrough();
    s1.on('end', () => inFlight--);
    s2.on('end', () => inFlight--);
    s1.end('<c1>');
    gates.get('c1')!.resolve(s1);

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(requested).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(maxInFlight).toBeLessThanOrEqual(2);

    /** Resolve c4 before c3, then resolve c3, then c5. */
    const s4 = Readable.from(['<c4>']);
    s4.on('end', () => inFlight--);
    gates.get('c4')!.resolve(s4);
    const s3 = Readable.from(['<c3>']);
    s3.on('end', () => inFlight--);
    gates.get('c3')!.resolve(s3);

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(requested).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);

    const s5 = Readable.from(['<c5>']);
    s5.on('end', () => inFlight--);
    gates.get('c5')!.resolve(s5);

    await run;

    expect(res.audio).toBe('<c1><c2><c3><c4><c5>');
    expect(res.writableEnded).toBe(true);
    expect(maxInFlight).toBe(2);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('defaults concurrency to DEFAULT_TTS_PREFETCH_CHUNKS (serial) when omitted', async () => {
    const { res, http } = listener();
    const gates: Array<ReturnType<typeof deferred<Readable>>> = [];
    const requested: string[] = [];

    const run = streamSpeechChunks({
      res: http,
      chunks: makeChunks(['c1', 'c2', 'c3']),
      signal: new AbortController().signal,
      synthesize: (text) => {
        requested.push(text);
        const gate = deferred<Readable>();
        gates.push(gate);
        return gate.promise;
      },
    });

    expect(DEFAULT_TTS_PREFETCH_CHUNKS).toBe(1);
    expect(requested).toEqual(['c1']);

    for (let i = 0; i < 3; i++) {
      while (!gates[i]) {
        await new Promise((r) => setImmediate(r));
      }
      gates[i].resolve(Readable.from([`<c${i + 1}>`]));
    }

    await run;
    expect(res.audio).toBe('<c1><c2><c3>');
  });

  it('runs strictly serially when prefetchChunks is 1', async () => {
    const { res, http } = listener();
    const events: string[] = [];

    await streamSpeechChunks({
      res: http,
      chunks: makeChunks(['one', 'two', 'three']),
      signal: new AbortController().signal,
      prefetchChunks: 1,
      synthesize: async (text) => {
        events.push(`request ${text}`);
        const stream = Readable.from([`<${text}>`]);
        stream.on('end', () => events.push(`done ${text}`));
        return stream;
      },
    });

    expect(events).toEqual([
      'request one',
      'done one',
      'request two',
      'done two',
      'request three',
      'done three',
    ]);
    expect(res.audio).toBe('<one><two><three>');
  });

  it('makes no provider requests when the client already left before start', async () => {
    const { res, http } = listener();
    const synthesize = jest.fn();

    await streamSpeechChunks({
      res: http,
      chunks: makeChunks(['one', 'two']),
      signal: AbortSignal.abort(),
      synthesize,
    });

    expect(synthesize).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('cancels prefetched requests and destroys buffered streams when the first chunk fails', async () => {
    const { res, http } = listener();
    const signals: AbortSignal[] = [];
    const buffered = new PassThrough();
    const first = deferred<Readable>();
    const third = deferred<Readable>();
    const requested: string[] = [];
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      const run = streamSpeechChunks({
        res: http,
        chunks: makeChunks(['secret one', 'secret two', 'secret three', 'secret four']),
        signal: new AbortController().signal,
        prefetchChunks: 3,
        synthesize: (text, reqSignal) => {
          requested.push(text);
          signals.push(reqSignal);
          if (text === 'secret one') {
            return first.promise;
          }
          if (text === 'secret two') {
            return Promise.resolve(buffered);
          }
          return third.promise;
        },
      });

      await new Promise((r) => setImmediate(r));
      first.reject(new Error('provider 500'));
      await run;

      expect(requested).toEqual(['secret one', 'secret two', 'secret three']);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(buffered.destroyed).toBe(true);
      expect(signals[2].aborted).toBe(true);
      expect(isPrefetchCancel(signals[2].reason)).toBe(true);
      const logged = error.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logged).toContain('of 10 characters');
      expect(logged).not.toContain('secret one');
    } finally {
      error.mockRestore();
    }
  });

  it('captures a buffered stream error without crashing and stops launching later chunks', async () => {
    const { res, http } = listener();
    const first = new PassThrough();
    const second = new PassThrough();
    const requested: string[] = [];
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      const run = streamSpeechChunks({
        res: http,
        chunks: makeChunks(['one', 'two', 'three']),
        signal: new AbortController().signal,
        prefetchChunks: 2,
        synthesize: async (text) => {
          requested.push(text);
          return text === 'one' ? first : second;
        },
      });

      await new Promise((r) => setImmediate(r));
      /** Emit an error on chunk 2 while chunk 1 is still streaming. */
      second.destroy(new Error('upstream reset'));
      first.end('<one>');
      await run;

      expect(requested).toEqual(['one', 'two']);
      expect(res.audio).toBe('<one>');
      expect(res.destroyed).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('surfaces a premature close on a buffered stream instead of hanging', async () => {
    const { res, http } = listener();
    const first = new PassThrough();
    const second = new PassThrough();
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      const run = streamSpeechChunks({
        res: http,
        chunks: makeChunks(['one', 'two']),
        signal: new AbortController().signal,
        prefetchChunks: 2,
        synthesize: async (text) => (text === 'one' ? first : second),
      });

      await new Promise((r) => setImmediate(r));
      second.destroy();
      first.end('<one>');
      await run;

      expect(res.audio).toBe('<one>');
      expect(res.destroyed).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('aborts all prefetched requests with the disconnect signal when the client leaves mid-stream', async () => {
    const { res, http } = listener();
    const disconnect = new AbortController();
    const first = new PassThrough();
    const signals: AbortSignal[] = [];
    const second = deferred<Readable>();
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      const run = streamSpeechChunks({
        res: http,
        chunks: makeChunks(['one', 'two', 'three']),
        signal: disconnect.signal,
        prefetchChunks: 2,
        synthesize: (text, reqSignal) => {
          signals.push(reqSignal);
          return text === 'one' ? Promise.resolve(first) : second.promise;
        },
      });

      await new Promise((r) => setImmediate(r));
      disconnect.abort(new ClientDisconnectedError());
      res.destroy();
      await run;

      expect(signals[1].aborted).toBe(true);
      expect(isPrefetchCancel(signals[1].reason)).toBe(false);
      expect(isClientDisconnect(signals[1].reason)).toBe(true);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('never prefetches chunks past the first isFinished chunk', async () => {
    const { res, http } = listener();
    const requested: string[] = [];

    await streamSpeechChunks({
      res: http,
      chunks: [
        { text: 'one', isFinished: false },
        { text: 'two', isFinished: true },
        { text: 'unreachable', isFinished: true },
      ],
      signal: new AbortController().signal,
      prefetchChunks: 4,
      synthesize: async (text) => {
        requested.push(text);
        return Readable.from([`<${text}>`]);
      },
    });

    expect(requested).toEqual(['one', 'two']);
    expect(res.audio).toBe('<one><two>');
    expect(res.writableEnded).toBe(true);
  });

  it('ends the response cleanly when chunks is empty or no chunk marks isFinished', async () => {
    const empty = listener();
    const synthesize = jest.fn();
    await streamSpeechChunks({
      res: empty.http,
      chunks: [],
      signal: new AbortController().signal,
      synthesize,
    });
    expect(synthesize).not.toHaveBeenCalled();
    expect(empty.res.writableEnded).toBe(true);

    const open = listener();
    await streamSpeechChunks({
      res: open.http,
      chunks: [
        { text: 'one', isFinished: false },
        { text: 'two', isFinished: false },
      ],
      signal: new AbortController().signal,
      synthesize: async (text) => Readable.from([`<${text}>`]),
    });
    expect(open.res.audio).toBe('<one><two>');
    expect(open.res.writableEnded).toBe(true);
  });

  it.each([
    ['zero', 0, 1],
    ['negative', -5, 1],
    ['NaN', Number.NaN, DEFAULT_TTS_PREFETCH_CHUNKS],
    ['Infinity', Number.POSITIVE_INFINITY, DEFAULT_TTS_PREFETCH_CHUNKS],
  ])(
    'clamps invalid prefetchChunks (%s) safely',
    async (_label, prefetchChunks, expectedInitial) => {
      const { http } = listener();
      const gates: Array<ReturnType<typeof deferred<Readable>>> = [];
      const requested: string[] = [];

      const run = streamSpeechChunks({
        res: http,
        chunks: makeChunks(['c1', 'c2', 'c3', 'c4', 'c5']),
        signal: new AbortController().signal,
        prefetchChunks,
        synthesize: (text) => {
          requested.push(text);
          const gate = deferred<Readable>();
          gates.push(gate);
          return gate.promise;
        },
      });

      expect(requested).toHaveLength(expectedInitial);
      for (let i = 0; i < 5; i++) {
        while (!gates[i]) {
          await new Promise((r) => setImmediate(r));
        }
        gates[i].resolve(Readable.from([`<c${i + 1}>`]));
      }
      await run;
    },
  );

  it('destroys pending prefetched streams if the response closes mid-pipe without aborting signal', async () => {
    const { res, http } = listener();
    const first = new PassThrough();
    const buffered = new PassThrough();
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    try {
      const run = streamSpeechChunks({
        res: http,
        chunks: makeChunks(['one', 'two']),
        signal: new AbortController().signal,
        prefetchChunks: 2,
        synthesize: async (text) => (text === 'one' ? first : buffered),
      });

      await new Promise((r) => setImmediate(r));
      res.destroy();
      await run;

      expect(buffered.destroyed).toBe(true);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('destroys an already-started stream when a later chunk hits OpenIDReauthRequiredError', async () => {
    const { res, http } = listener();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const first = Readable.from([Buffer.from('chunk-1')]);

    try {
      await streamSpeechChunks({
        res: http,
        chunks: makeChunks(['one', 'two']),
        signal: new AbortController().signal,
        prefetchChunks: 1,
        synthesize: async (text) => {
          if (text === 'one') {
            return first;
          }
          throw new OpenIDReauthRequiredError('Session expired');
        },
      });

      expect(res.destroyed).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Session expired'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('prepareOpenAITTSRequest', () => {
  it('merges configured headers with user placeholders beneath provider headers', () => {
    const [url, data, headers] = prepareOpenAITTSRequest(
      {
        url: 'https://gateway.test/v1/audio/speech',
        apiKey: 'sk-test',
        model: 'tts-1',
        voices: ['alloy'],
        headers: {
          'x-end-user': '{{LIBRECHAT_USER_EMAIL}}',
          authorization: 'Bearer spoofed',
          'content-type': 'text/plain',
        },
      },
      'hello',
      'alloy',
      { id: 'u1', email: 'user@example.com' },
    );

    expect(url).toBe('https://gateway.test/v1/audio/speech');
    expect(data).toEqual({ input: 'hello', model: 'tts-1', voice: 'alloy', backend: undefined });
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test',
      'x-end-user': 'user@example.com',
    });
  });

  it('expands env placeholders in the configured url', () => {
    const previous = process.env.TTS_BASE_URI;
    process.env.TTS_BASE_URI = 'http://127.0.0.1:8000';
    try {
      const [url] = prepareOpenAITTSRequest(
        { url: '${TTS_BASE_URI}/audio/speech', apiKey: 'sk-test', model: 'tts-1' },
        'hello',
      );
      expect(url).toBe('http://127.0.0.1:8000/audio/speech');
    } finally {
      if (previous === undefined) {
        delete process.env.TTS_BASE_URI;
      } else {
        process.env.TTS_BASE_URI = previous;
      }
    }
  });

  it('omits Authorization header when apiKey is missing, empty, or an unset env variable', () => {
    const envName = 'UNSET_TTS_OPENAI_API_KEY_SPEC';
    const setEnvName = 'SET_TTS_OPENAI_API_KEY_SPEC';
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    delete process.env[envName];
    process.env[setEnvName] = 'sk-tts-env';
    try {
      for (const apiKey of [undefined, '', '   ', `\${${envName}}`, ` \${${envName}} `]) {
        const [, , headers] = prepareOpenAITTSRequest(
          {
            url: 'http://localhost:8020/v1/audio/speech',
            model: 'tts-1',
            voices: ['alloy'],
            ...(apiKey !== undefined && { apiKey }),
          },
          'hello',
          'alloy',
        );
        expect(headers).toEqual({ 'Content-Type': 'application/json' });
        expect(headers.Authorization).toBeUndefined();
      }

      const [, , resolvedHeaders] = prepareOpenAITTSRequest(
        {
          url: 'http://localhost:8020/v1/audio/speech',
          apiKey: `\${${setEnvName}}`,
          model: 'tts-1',
          voices: ['alloy'],
        },
        'hello',
        'alloy',
      );
      expect(resolvedHeaders.Authorization).toBe('Bearer sk-tts-env');

      const unsetWarnings = warn.mock.calls
        .map(([msg]) => String(msg))
        .filter((msg) => msg.includes(envName));
      expect(unsetWarnings).toHaveLength(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-tts-env');
    } finally {
      warn.mockRestore();
      delete process.env[envName];
      delete process.env[setEnvName];
    }
  });

  it('rejects an unavailable voice when voices are restricted', () => {
    expect(() =>
      prepareOpenAITTSRequest(
        { apiKey: 'sk-test', model: 'tts-1', voices: ['alloy'] },
        'hi',
        'onyx',
      ),
    ).toThrow('Voice onyx is not available.');
  });
});

describe('prepareAzureOpenAITTSRequest, prepareElevenLabsTTSRequest, and prepareLocalAITTSRequest', () => {
  const corruptedV3 = 'v3:0123456789abcdef0123456789abcdef:deadbeef';
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('builds Azure OpenAI TTS requests and omits api-key for missing, blank, undecryptable, or unset env keys', () => {
    const envName = 'UNSET_AZURE_TTS_KEY_SPEC';
    delete process.env[envName];
    const base = {
      instanceName: 'my-inst',
      deploymentName: 'tts-dep',
      apiVersion: '2024-02-01',
      model: 'tts-1',
      voices: ['alloy'],
    };

    const [url, data, headers] = prepareAzureOpenAITTSRequest(
      { ...base, apiKey: 'az-key' },
      'hello',
      'alloy',
    );
    expect(url).toBe(
      'https://my-inst.openai.azure.com/openai/deployments/tts-dep/audio/speech?api-version=2024-02-01',
    );
    expect(data).toEqual({ model: 'tts-1', input: 'hello', voice: 'alloy' });
    expect(headers).toEqual({ 'Content-Type': 'application/json', 'api-key': 'az-key' });

    for (const apiKey of [undefined, '', '   ', corruptedV3, `\${${envName}}`]) {
      const [, , keylessHeaders] = prepareAzureOpenAITTSRequest(
        { ...base, ...(apiKey !== undefined && { apiKey }) },
        'hello',
        'alloy',
      );
      expect(keylessHeaders).toEqual({ 'Content-Type': 'application/json' });
    }

    expect(() =>
      prepareAzureOpenAITTSRequest({ ...base, apiKey: 'az-key' }, 'hello', 'onyx'),
    ).toThrow('Voice onyx is not available.');
  });

  it('builds ElevenLabs TTS requests and omits xi-api-key for missing, blank, undecryptable, or unset env keys', () => {
    const envName = 'UNSET_ELEVENLABS_TTS_KEY_SPEC';
    delete process.env[envName];
    const base = {
      model: 'eleven_monolingual_v1',
      voices: ['Rachel'],
      voice_settings: { stability: 0.5 },
    };

    const [url, data, headers] = prepareElevenLabsTTSRequest(
      { ...base, apiKey: 'el-key' },
      'hello',
      'Rachel',
      true,
    );
    expect(url).toBe('https://api.elevenlabs.io/v1/text-to-speech/Rachel/stream');
    expect(data).toEqual({
      model_id: 'eleven_monolingual_v1',
      text: 'hello',
      voice_settings: {
        similarity_boost: undefined,
        stability: 0.5,
        style: undefined,
        use_speaker_boost: undefined,
      },
      pronunciation_dictionary_locators: undefined,
    });
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      'xi-api-key': 'el-key',
      Accept: 'audio/mpeg',
    });

    for (const apiKey of [undefined, '', '   ', corruptedV3, `\${${envName}}`]) {
      const [, , keylessHeaders] = prepareElevenLabsTTSRequest(
        { ...base, ...(apiKey !== undefined && { apiKey }) },
        'hello',
        'Rachel',
        false,
      );
      expect(keylessHeaders).toEqual({
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      });
    }

    expect(() =>
      prepareElevenLabsTTSRequest({ ...base, apiKey: 'el-key' }, 'hello', 'Other', false),
    ).toThrow('Voice Other is not available.');
  });

  it('builds LocalAI TTS requests and omits Authorization for missing, blank, undecryptable, or unset env keys', () => {
    const envName = 'UNSET_LOCALAI_TTS_KEY_SPEC';
    delete process.env[envName];
    const base = {
      url: 'http://localhost:8080/tts',
      voices: ['en'],
      backend: 'piper',
    };

    const [url, data, headers] = prepareLocalAITTSRequest(
      { ...base, apiKey: 'local-key' },
      'hello',
      'en',
    );
    expect(url).toBe('http://localhost:8080/tts');
    expect(data).toEqual({ input: 'hello', model: 'en', backend: 'piper' });
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer local-key',
    });

    for (const apiKey of [undefined, '', '   ', corruptedV3, `\${${envName}}`]) {
      const [, , keylessHeaders] = prepareLocalAITTSRequest(
        { ...base, ...(apiKey !== undefined && { apiKey }) },
        'hello',
        'en',
      );
      expect(keylessHeaders).toEqual({ 'Content-Type': 'application/json' });
    }

    expect(() => prepareLocalAITTSRequest(base, 'hello', 'fr')).toThrow(
      'Voice fr is not available.',
    );
  });
});
