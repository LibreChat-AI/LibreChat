import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, renderHook } from '@testing-library/react';
import { changeLanguageSafely, initializeI18n } from '~/locales/i18n';
import useSpeechToTextExternal from '../useSpeechToTextExternal';
import translationDe from '~/locales/de/translation.json';
import translationEn from '~/locales/en/translation.json';
import store from '~/store';

/**
 * Everything this hook holds open is a device resource: the recorder, the
 * microphone tracks, the silence monitor's frame loop and its audio graph.
 * Navigating away mid-take reaches none of the stop handlers, so these cases
 * pin the teardown rather than the happy path.
 */

type SpeechMutationOptions = {
  onSuccess?: (data: { text: string }) => void;
  onError?: (error?: unknown) => void;
};
const mockProcessAudio = jest.fn();
const mockShowToast = jest.fn();
jest.mock('~/data-provider', () => ({
  useSpeechToTextMutation: (_options: SpeechMutationOptions) => {
    return { mutate: mockProcessAudio, isLoading: false };
  },
}));

jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: mockShowToast }),
}));

type Toast = { message: string; status: string };
type Key = keyof typeof translationEn;

const toastsShown = (): Toast[] => mockShowToast.mock.calls.map(([toast]: [Toast]) => toast);

/** What a reader sees for `key`: the German text when that catalog has it, otherwise the
 *  English text i18next falls back to, so this stays right once a translation lands. */
const textOf = (key: Key, lang: 'en' | 'de' = 'en'): string =>
  (lang === 'de' ? (translationDe as Partial<Record<Key, string>>)[key] : undefined) ??
  translationEn[key];

type RecorderListener = (event: BlobEvent) => void;

class FakeMediaRecorder {
  static supportedType = 'audio/webm';
  static instances: FakeMediaRecorder[] = [];

  static isTypeSupported(type: string): boolean {
    return type === FakeMediaRecorder.supportedType;
  }

  state: 'inactive' | 'recording' = 'inactive';
  /** A browser queues `stop` behind other work; while set, the event waits for `deliverStop`. */
  holdStop = false;
  readonly mimeType: string;
  private readonly handlers = new Map<string, RecorderListener[]>();

  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    this.mimeType = options?.mimeType ?? '';
    FakeMediaRecorder.instances.push(this);
  }

  addEventListener(type: string, handler: RecorderListener) {
    const existing = this.handlers.get(type) ?? [];
    existing.push(handler);
    this.handlers.set(type, existing);
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    if (!this.holdStop) {
      this.emit('stop');
    }
  }

  deliverStop() {
    this.emit('stop');
  }

  emitData(data: Blob) {
    this.emit('dataavailable', { data } as BlobEvent);
  }

  private emit(type: string, event?: BlobEvent) {
    for (const handler of this.handlers.get(type) ?? []) {
      handler(event as BlobEvent);
    }
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];

  state: AudioContextState = 'running';
  close = jest.fn(() => {
    this.state = 'closed';
    return Promise.resolve();
  });

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource() {
    return { connect: jest.fn() };
  }

  createAnalyser() {
    return new FakeAnalyser();
  }
}

/** Refuses what the Web Audio spec has a real analyser refuse: a floor that does not sit
 *  under its ceiling. */
class FakeAnalyser {
  frequencyBinCount = 32;
  getByteFrequencyData = jest.fn();
  maxDecibels = -30;
  private floor = -100;

  get minDecibels() {
    return this.floor;
  }

  set minDecibels(value: number) {
    if (value >= this.maxDecibels) {
      throw new DOMException('minDecibels must be below maxDecibels', 'IndexSizeError');
    }
    this.floor = value;
  }
}

const makeStream = () => {
  const track = { stop: jest.fn(), kind: 'audio' };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
};

const AUTO_SEND_SECONDS = 2;

let mockGetUserMedia: jest.Mock;
let mockCancelAnimationFrame: jest.Mock;
let currentTrack: { stop: jest.Mock };
let originalRequestAnimationFrame: typeof window.requestAnimationFrame;
let originalCancelAnimationFrame: typeof window.cancelAnimationFrame;
let frameId = 0;

function setup({
  autoSendText = -1,
  decibelValue = -45,
}: { autoSendText?: number; decibelValue?: number } = {}) {
  localStorage.setItem('decibelValue', JSON.stringify(decibelValue));
  const setText = jest.fn();
  const onTranscriptionComplete = jest.fn();
  const onTranscriptionSettled = jest.fn();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.speechToText, true);
        set(store.autoTranscribeAudio, true);
      }}
    >
      {children}
    </RecoilRoot>
  );
  const rendered = renderHook(
    () =>
      useSpeechToTextExternal(
        setText,
        onTranscriptionComplete,
        onTranscriptionSettled,
        autoSendText,
      ),
    { wrapper },
  );
  return { ...rendered, setText, onTranscriptionComplete, onTranscriptionSettled };
}

const start = async (begin: () => void) => {
  await act(async () => {
    begin();
  });
};

describe('useSpeechToTextExternal', () => {
  beforeAll(async () => {
    await initializeI18n();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.supportedType = 'audio/webm';
    FakeAudioContext.instances = [];
    frameId = 0;

    const { stream, track } = makeStream();
    currentTrack = track;
    mockGetUserMedia = jest.fn(() => Promise.resolve(stream));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: mockGetUserMedia },
    });

    global.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;
    global.AudioContext = FakeAudioContext as unknown as typeof AudioContext;

    originalRequestAnimationFrame = window.requestAnimationFrame;
    originalCancelAnimationFrame = window.cancelAnimationFrame;
    mockCancelAnimationFrame = jest.fn();
    /* The loop is registered but never run: what matters here is that the id it
       leaves behind is the one the teardown cancels. */
    window.requestAnimationFrame = jest.fn(() => {
      frameId += 1;
      return frameId;
    }) as unknown as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = mockCancelAnimationFrame;
  });

  afterEach(async () => {
    jest.useRealTimers();
    window.requestAnimationFrame = originalRequestAnimationFrame;
    window.cancelAnimationFrame = originalCancelAnimationFrame;
    await changeLanguageSafely('en');
  });

  it('keeps discarded audio out of the next recording when final events arrive late', async () => {
    const { result, setText } = setup();
    await start(() => result.current.externalStartRecording(1));
    const first = FakeMediaRecorder.instances[0];
    first.holdStop = true;
    act(() => result.current.externalAbortRecording());

    await start(() => result.current.externalStartRecording(2));
    const second = FakeMediaRecorder.instances[1];
    const kept = new Blob(['second']);
    act(() => {
      second.emitData(kept);
      first.emitData(new Blob(['discarded']));
      first.deliverStop();
    });
    const uploads = () =>
      mockProcessAudio.mock.calls.map(([form]: [FormData]) => (form.get('audio') as File).size);
    expect(uploads()).toEqual([]);
    expect(result.current.isListening).toBe(true);

    act(() => result.current.externalStopRecording());
    expect(second.state).toBe('inactive');
    expect(uploads()).toEqual([kept.size]);
    const [, callbacks] = mockProcessAudio.mock.calls[0];
    act(() => callbacks.onSuccess({ text: 'second' }));
    expect(setText).toHaveBeenCalledWith('second', 2);
  });

  it('records with a mime type the browser reports as supported', async () => {
    FakeMediaRecorder.supportedType = 'audio/mp4';
    const { result } = setup();
    await start(result.current.externalStartRecording);

    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(FakeMediaRecorder.instances[0].mimeType).toBe('audio/mp4');
  });

  /* -30 dB is the top of the sensitivity slider and the analyser's default ceiling;
     librechat.yaml accepts any number above it. */
  it.each([-30, 0])('records with the silence threshold at %i dB', async (decibelValue) => {
    const { result } = setup({ decibelValue });

    await start(result.current.externalStartRecording);

    expect(toastsShown()).toEqual([]);
    expect(result.current.isListening).toBe(true);
    expect(FakeMediaRecorder.instances[0].state).toBe('recording');
  });

  it('records for one field at a time, and frees the microphone however a take ends', async () => {
    const first = setup();
    const second = setup();
    await start(first.result.current.externalStartRecording);
    await start(second.result.current.externalStartRecording);
    expect(second.result.current.isListening).toBe(false);
    expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
    expect(toastsShown()).toEqual([{ message: textOf('com_ui_speech_in_use'), status: 'warning' }]);

    act(() => first.result.current.externalAbortRecording());
    mockGetUserMedia.mockRejectedValueOnce(new Error('denied'));
    await start(second.result.current.externalStartRecording);
    expect(second.result.current.isListening).toBe(false);

    await start(first.result.current.externalStartRecording);
    expect(first.result.current.isListening).toBe(true);
    first.unmount();
    await start(second.result.current.externalStartRecording);
    expect(second.result.current.isListening).toBe(true);
    second.unmount();
  });

  /* A webview can expose `getUserMedia` without `MediaRecorder`. Asking for the
     microphone first left a live capture behind a UI with no Stop control,
     because construction throws before `isListening` ever turns on. */
  it('does not open the microphone where the browser has no MediaRecorder', async () => {
    Reflect.deleteProperty(globalThis, 'MediaRecorder');
    const { result } = setup();

    await start(result.current.externalStartRecording);

    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(result.current.isListening).toBe(false);
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_recording_not_supported'), status: 'error' },
    ]);
  });

  it('releases the microphone when the recorder cannot be constructed', async () => {
    global.MediaRecorder = class {
      static isTypeSupported = FakeMediaRecorder.isTypeSupported;
      constructor() {
        throw new Error('MediaRecorder unavailable');
      }
    } as unknown as typeof MediaRecorder;
    const { result } = setup();

    await start(result.current.externalStartRecording);

    expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
    expect(currentTrack.stop).toHaveBeenCalledTimes(1);
    expect(result.current.isListening).toBe(false);
    /* The browser's exception text is English and technical; it stays out of the toast. */
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_recording_start_error'), status: 'error' },
    ]);
  });

  /* The recorder's `stop` handler runs from a listener registered at start, so
     a mime type read from state there would be a render behind the recorder. */
  it('uploads the take packed as the format it was recorded in', async () => {
    FakeMediaRecorder.supportedType = 'audio/mp4';
    const { result } = setup();
    await start(result.current.externalStartRecording);

    const recorder = FakeMediaRecorder.instances[0];
    act(() => recorder.emitData(new Blob(['take'], { type: 'audio/mp4' })));
    act(() => result.current.externalStopRecording());

    expect(mockProcessAudio).toHaveBeenCalledTimes(1);
    const formData: FormData = mockProcessAudio.mock.calls[0][0];
    const uploaded = formData.get('audio') as File;
    expect(uploaded.name).toBe('audio.m4a');
    expect(uploaded.type).toBe('audio/mp4');
  });

  it('stops the recorder, the microphone and the silence monitor on unmount', async () => {
    const { result, unmount } = setup();
    await start(result.current.externalStartRecording);

    const recorder = FakeMediaRecorder.instances[0];
    expect(recorder.state).toBe('recording');
    expect(window.requestAnimationFrame).toHaveBeenCalled();

    act(() => unmount());

    expect(recorder.state).toBe('inactive');
    expect(currentTrack.stop).toHaveBeenCalled();
    expect(mockCancelAnimationFrame).toHaveBeenCalledWith(frameId);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalled();
    /* The take was dropped, not transcribed: nothing is left to submit into. */
    expect(mockProcessAudio).not.toHaveBeenCalled();
  });

  /* Stop, abort and unmount share one release, so each must end the silence monitor
     along with the microphone: its frame loop and its audio graph outlive the take
     otherwise, and every take leaves another audio context open. */
  it.each([
    ['stop', (hook: ReturnType<typeof setup>['result']) => hook.current.externalStopRecording()],
    ['abort', (hook: ReturnType<typeof setup>['result']) => hook.current.externalAbortRecording()],
  ])('ends the silence monitor and the microphone on %s', async (_name, end) => {
    const { result } = setup();
    await start(result.current.externalStartRecording);
    expect(FakeAudioContext.instances).toHaveLength(1);

    act(() => end(result));

    expect(mockCancelAnimationFrame).toHaveBeenCalledWith(frameId);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
    expect(currentTrack.stop).toHaveBeenCalledTimes(1);
    expect(result.current.isListening).toBe(false);
  });

  /* The browser ends a recorder by itself when every track of its stream ends (a headset
     disconnects, the permission is revoked) and fires `stop` though nothing asked for it.
     Nothing else tells the hook the take is over, so the fake's own `stop()` stands in for it. */
  describe('when the browser ends the recording by itself', () => {
    it('ends the take the way Stop does and transcribes what was heard', async () => {
      const { result, setText, onTranscriptionSettled } = setup();
      await start(result.current.externalStartRecording);
      const recorder = FakeMediaRecorder.instances[0];
      act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));

      act(() => recorder.stop());

      expect(result.current.isListening).toBe(false);
      expect(currentTrack.stop).toHaveBeenCalledTimes(1);
      expect(mockCancelAnimationFrame).toHaveBeenCalledWith(frameId);
      expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
      expect(mockProcessAudio).toHaveBeenCalledTimes(1);

      act(() =>
        mockProcessAudio.mock.calls[0]?.[1]?.onSuccess?.({ text: 'heard before it ended' }),
      );
      expect(setText).toHaveBeenCalledWith('heard before it ended', undefined);
      expect(onTranscriptionSettled).toHaveBeenCalledTimes(1);
      expect(toastsShown()).toEqual([]);
    });

    it('settles a take that ended before anything was heard', async () => {
      const { result, onTranscriptionSettled } = setup();
      await start(result.current.externalStartRecording);

      act(() => FakeMediaRecorder.instances[0].stop());

      expect(result.current.isListening).toBe(false);
      expect(currentTrack.stop).toHaveBeenCalledTimes(1);
      expect(mockCancelAnimationFrame).toHaveBeenCalledWith(frameId);
      expect(mockProcessAudio).not.toHaveBeenCalled();
      expect(onTranscriptionSettled).toHaveBeenCalledTimes(1);
      expect(toastsShown()).toEqual([
        { message: textOf('com_ui_speech_too_short'), status: 'warning' },
      ]);
    });

    /* A recorder that was stopped on purpose can deliver its `stop` after the next take is
       already listening. That event must not end the take that replaced it. */
    it('leaves a newer take alone when the recorder it replaced ends late', async () => {
      const { result } = setup();
      await start(result.current.externalStartRecording);
      const replaced = FakeMediaRecorder.instances[0];
      replaced.holdStop = true;
      act(() => result.current.externalStopRecording());

      const next = makeStream();
      mockGetUserMedia.mockImplementation(() => Promise.resolve(next.stream));
      await start(result.current.externalStartRecording);
      expect(FakeMediaRecorder.instances).toHaveLength(2);
      expect(result.current.isListening).toBe(true);

      act(() => replaced.deliverStop());

      expect(result.current.isListening).toBe(true);
      expect(next.track.stop).not.toHaveBeenCalled();
    });
  });

  it('stops a microphone stream that arrives after the composer is gone', async () => {
    const { stream, track } = makeStream();
    let grant: () => void = () => undefined;
    mockGetUserMedia.mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          grant = () => resolve(stream);
        }),
    );

    const { result, unmount } = setup();
    act(() => result.current.externalStartRecording());
    act(() => unmount());

    await act(async () => {
      grant();
    });

    expect(track.stop).toHaveBeenCalled();
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it('drops a queued auto-send when the composer unmounts', async () => {
    jest.useFakeTimers();
    const { result, onTranscriptionComplete, unmount } = setup({ autoSendText: AUTO_SEND_SECONDS });
    await start(result.current.externalStartRecording);

    act(() => mockProcessAudio.mock.calls[0]?.[1]?.onSuccess?.({ text: 'words in flight' }));
    act(() => unmount());
    act(() => jest.advanceTimersByTime(AUTO_SEND_SECONDS * 1000));

    expect(onTranscriptionComplete).not.toHaveBeenCalled();
  });
  it('settles after a transcription is written', async () => {
    const { result, setText, onTranscriptionSettled } = setup();
    await start(result.current.externalStartRecording);
    const recorder = FakeMediaRecorder.instances[0];
    act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
    act(() => result.current.externalStopRecording());
    act(() => mockProcessAudio.mock.calls[0]?.[1]?.onSuccess?.({ text: 'settled words' }));
    expect(setText).toHaveBeenCalledWith('settled words', undefined);
    expect(onTranscriptionSettled).toHaveBeenCalledTimes(1);
  });

  it('settles a take that is too short to upload', async () => {
    const { result, onTranscriptionSettled } = setup();
    await start(result.current.externalStartRecording);

    act(() => result.current.externalStopRecording());

    expect(mockProcessAudio).not.toHaveBeenCalled();
    expect(onTranscriptionSettled).toHaveBeenCalledTimes(1);
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_too_short'), status: 'warning' },
    ]);
  });

  /* A provider failure, an empty transcript and an unreachable server all reach
     `onError` alike, so the toast must not guess that the audio was too short. */
  it('reports a failed transcription without blaming the length of the audio', async () => {
    const { result, setText, onTranscriptionSettled } = setup();
    await start(result.current.externalStartRecording);
    const recorder = FakeMediaRecorder.instances[0];
    act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
    act(() => result.current.externalStopRecording());

    act(() => mockProcessAudio.mock.calls[0]?.[1]?.onError?.(new Error('Request failed')));

    expect(setText).not.toHaveBeenCalled();
    expect(onTranscriptionSettled).toHaveBeenCalledTimes(1);
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_transcription_failed'), status: 'error' },
    ]);
  });

  it('shows the calm no-speech warning without touching composer text or auto-sending on empty transcript responses', async () => {
    jest.useFakeTimers();
    const { result, setText, onTranscriptionComplete, onTranscriptionSettled } = setup({
      autoSendText: 0,
    });
    const recordAndUpload = async () => {
      await start(result.current.externalStartRecording);
      const recorder = FakeMediaRecorder.instances.at(-1)!;
      act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
      act(() => result.current.externalStopRecording());
      return mockProcessAudio.mock.calls.at(-1)?.[1];
    };

    const first = await recordAndUpload();
    act(() =>
      first?.onError?.({
        response: {
          status: 400,
          data: { code: 'EMPTY_EXTRACTED_TEXT', message: 'com_error_files_no_readable_text' },
        },
      }),
    );

    const second = await recordAndUpload();
    act(() => second?.onSuccess?.({ text: '   ' }));
    act(() => jest.runAllTimers());

    expect(setText).not.toHaveBeenCalled();
    expect(onTranscriptionComplete).not.toHaveBeenCalled();
    expect(onTranscriptionSettled).toHaveBeenCalledTimes(2);
    expect(result.current.isLoading).toBe(false);
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_no_speech'), status: 'warning' },
      { message: textOf('com_ui_speech_no_speech'), status: 'warning' },
    ]);
  });

  it('maps actionable STT refusal responses to localized error toasts and keeps generic 400 failures as errors', async () => {
    const { result } = setup();
    const submitError = async (error: unknown) => {
      await start(result.current.externalStartRecording);
      const recorder = FakeMediaRecorder.instances.at(-1)!;
      act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
      act(() => result.current.externalStopRecording());
      act(() => mockProcessAudio.mock.calls.at(-1)?.[1]?.onError?.(error));
    };

    await submitError({
      response: {
        status: 413,
        data: { code: 'STT_AUDIO_TOO_LARGE', message: 'raw provider text' },
      },
    });
    await submitError({
      response: { status: 429, data: { message: 'Too many STT requests. Try again later' } },
    });
    await submitError({
      response: {
        status: 415,
        data: { code: 'STT_UNSUPPORTED_AUDIO', message: 'raw provider text' },
      },
    });
    await submitError({
      response: { status: 400, data: { code: 'STT_AUDIO_REJECTED', message: 'raw provider text' } },
    });

    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_audio_too_large'), status: 'error' },
      { message: textOf('com_ui_speech_busy'), status: 'error' },
      { message: textOf('com_ui_speech_audio_unsupported'), status: 'error' },
      { message: textOf('com_ui_speech_transcription_failed'), status: 'error' },
    ]);
  });

  it('asks the user to wait while the previous take is still being transcribed', async () => {
    const { result } = setup();
    await start(result.current.externalStartRecording);
    const recorder = FakeMediaRecorder.instances[0];
    act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
    act(() => result.current.externalStopRecording());

    await start(result.current.externalStartRecording);

    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_transcription_pending'), status: 'warning' },
    ]);
  });

  it('reports a refused microphone in the UI language', async () => {
    mockGetUserMedia.mockImplementation(() =>
      Promise.reject(new DOMException('Permission denied', 'NotAllowedError')),
    );
    const { result } = setup();

    await start(result.current.externalStartRecording);

    expect(result.current.isListening).toBe(false);
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_microphone_unavailable'), status: 'error' },
    ]);
  });

  it('localizes the start and stop refusals', async () => {
    const { result } = setup();
    act(() => result.current.externalStopRecording());
    await start(result.current.externalStartRecording);
    act(() => result.current.externalStartRecording());
    /* A recorder that left the recording state without its `stop` event. */
    FakeMediaRecorder.instances[0].state = 'inactive';
    act(() => result.current.externalStopRecording());

    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_not_recording'), status: 'warning' },
      { message: textOf('com_ui_speech_already_recording'), status: 'warning' },
      { message: textOf('com_ui_speech_not_recording'), status: 'error' },
    ]);
  });

  it('waits 15 seconds for speech to start, and 3 once it paused', async () => {
    jest.useFakeTimers();
    let frame: FrameRequestCallback = () => undefined;
    window.requestAnimationFrame = jest.fn((callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    let level = 0;
    jest.spyOn(FakeAudioContext.prototype, 'createAnalyser').mockImplementation(() =>
      Object.assign(new FakeAnalyser(), {
        getByteFrequencyData: jest.fn((data: Uint8Array) => void data.fill(level)),
      }),
    );
    const { result } = setup();
    const listenFor = (seconds: number) => {
      act(() => {
        jest.advanceTimersByTime(seconds * 1000);
        frame(0);
      });
      return result.current.isListening;
    };

    await start(result.current.externalStartRecording);
    expect(listenFor(14)).toBe(true);
    expect(listenFor(2)).toBe(false);

    await start(result.current.externalStartRecording);
    level = 200;
    expect(listenFor(1)).toBe(true);
    level = 0;
    expect(listenFor(2)).toBe(true);
    expect(listenFor(2)).toBe(false);
  });

  /* A provider answers near-silence with a confident phrase, which lands as a message
     nobody spoke. The monitor's threshold sits above soft speech, so a take it heard
     nothing in is judged by what the recording holds. */
  describe('a take the silence monitor heard nothing in', () => {
    const tone = (amplitude: number) =>
      Float32Array.from({ length: 22050 }, (_, index) => amplitude * Math.sin(index / 10));

    const decodeAs = (decode: () => Promise<Float32Array>) => {
      global.OfflineAudioContext = class {
        async decodeAudioData() {
          const samples = await decode();
          return {
            length: samples.length,
            sampleRate: 22050,
            numberOfChannels: 1,
            getChannelData: () => samples,
          };
        }
      } as unknown as typeof OfflineAudioContext;
    };

    const recordUnheard = async (
      hook: ReturnType<typeof setup>['result'],
      begin: () => void = hook.current.externalStartRecording,
    ) => {
      let frame: FrameRequestCallback = () => undefined;
      window.requestAnimationFrame = jest.fn((callback: FrameRequestCallback) => {
        frame = callback;
        return 1;
      });
      await start(begin);
      act(() => frame(0));
      const take = new Blob(['take'], { type: 'audio/webm' });
      act(() => FakeMediaRecorder.instances[0].emitData(take));
    };

    beforeAll(() => {
      Blob.prototype.arrayBuffer ??= () => Promise.resolve(new ArrayBuffer(4));
    });

    afterEach(() => {
      Reflect.deleteProperty(globalThis, 'OfflineAudioContext');
    });

    it('is not sent when the recording is silent', async () => {
      decodeAs(async () => tone(0.001));
      const { result, onTranscriptionSettled } = setup();
      await recordUnheard(result);

      await act(async () => result.current.externalStopRecording());

      expect(mockProcessAudio).not.toHaveBeenCalled();
      expect(onTranscriptionSettled).toHaveBeenCalledTimes(1);
      expect(result.current.isLoading).toBe(false);
      expect(toastsShown()).toEqual([
        { message: textOf('com_ui_speech_no_speech'), status: 'warning' },
      ]);
    });

    it.each([
      ['holds soft speech', async () => tone(0.01)],
      ['cannot be decoded', () => Promise.reject(new Error('EncodingError'))],
    ])('is still sent when the recording %s', async (_name, decode) => {
      decodeAs(decode);
      const { result } = setup();
      await recordUnheard(result);

      await act(async () => result.current.externalStopRecording());

      expect(mockProcessAudio).toHaveBeenCalledTimes(1);
      expect(toastsShown()).toEqual([]);
    });

    it('waits in the composer when nobody turned the microphone on', async () => {
      decodeAs(async () => tone(0.01));
      const { result, setText, onTranscriptionComplete } = setup({ autoSendText: 0 });
      await recordUnheard(result, () => result.current.externalStartRecording(1, true));
      await act(async () => result.current.externalStopRecording());

      const [, { onSuccess }] = mockProcessAudio.mock.calls[0];
      jest.useFakeTimers();
      act(() => onSuccess({ text: 'Thank you.' }));
      act(() => jest.runAllTimers());

      expect(setText).toHaveBeenCalledWith('Thank you.', 1);
      expect(onTranscriptionComplete).not.toHaveBeenCalled();
    });

    it('is not sent when it is dropped while the recording is being read', async () => {
      decodeAs(async () => tone(0.01));
      const { result } = setup();
      await recordUnheard(result);

      await act(async () => {
        result.current.externalStopRecording();
        result.current.externalAbortRecording();
      });

      expect(mockProcessAudio).not.toHaveBeenCalled();
      expect(result.current.isLoading).toBe(false);
    });
  });

  /* A key the UI language has no translation for yet reads as English, never as the key. */
  it('shows its toasts in the UI language, in English where it has no translation', async () => {
    await act(async () => {
      await changeLanguageSafely('de');
    });
    mockGetUserMedia.mockImplementationOnce(() =>
      Promise.reject(new DOMException('Permission denied', 'NotAllowedError')),
    );
    const { result } = setup();
    await start(result.current.externalStartRecording);
    await start(result.current.externalStartRecording);
    const recorder = FakeMediaRecorder.instances[0];
    act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
    act(() => result.current.externalStopRecording());

    act(() => mockProcessAudio.mock.calls[0]?.[1]?.onError?.(new Error('Request failed')));

    expect(translationDe).toHaveProperty('com_ui_microphone_unavailable');
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_microphone_unavailable', 'de'), status: 'error' },
      { message: textOf('com_ui_speech_transcription_failed', 'de'), status: 'error' },
    ]);
  });

  /* The browser can take seconds to answer, and nothing is recording yet for a Stop
     to reach. Whatever the user does in that window must still leave exactly one
     capture, owned by the take that asked for it, or none. */
  describe('while the browser is still granting the microphone', () => {
    const deferMicrophone = () => {
      const grants: Array<() => void> = [];
      const streams: Array<ReturnType<typeof makeStream>> = [];
      mockGetUserMedia.mockImplementation(
        () =>
          new Promise<MediaStream>((resolve) => {
            const next = makeStream();
            streams.push(next);
            grants.push(() => resolve(next.stream));
          }),
      );
      return { grants, streams };
    };

    it('opens one capture and one recorder when the take is started twice', async () => {
      const { grants, streams } = deferMicrophone();
      const { result, setText } = setup();

      act(() => result.current.externalStartRecording(1));
      act(() => result.current.externalStartRecording(2));
      await act(async () => grants.forEach((grant) => grant()));

      expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
      expect(FakeMediaRecorder.instances).toHaveLength(1);
      expect(result.current.isListening).toBe(true);

      const recorder = FakeMediaRecorder.instances[0];
      act(() => recorder.emitData(new Blob(['take'], { type: 'audio/webm' })));
      act(() => result.current.externalStopRecording());

      /* Nothing is left running, and the words belong to the take that is on screen. */
      expect(recorder.state).toBe('inactive');
      expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
      act(() => mockProcessAudio.mock.calls[0]?.[1]?.onSuccess?.({ text: 'second take' }));
      expect(setText).toHaveBeenCalledWith('second take', 2);
    });

    it('opens nothing for a take dropped before the answer, and says nothing about it', async () => {
      const { grants, streams } = deferMicrophone();
      const { result } = setup();

      act(() => result.current.externalStartRecording(1));
      act(() => result.current.externalAbortRecording());
      await act(async () => grants.forEach((grant) => grant()));

      expect(FakeMediaRecorder.instances).toHaveLength(0);
      expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
      expect(result.current.isListening).toBe(false);
      expect(toastsShown()).toEqual([]);
    });

    it('stays quiet when the browser refuses a take that was already dropped', async () => {
      let refuse: () => void = () => undefined;
      mockGetUserMedia.mockImplementation(
        () =>
          new Promise<MediaStream>((_resolve, reject) => {
            refuse = () => reject(new DOMException('Permission denied', 'NotAllowedError'));
          }),
      );
      const { result } = setup();

      act(() => result.current.externalStartRecording(1));
      act(() => result.current.externalAbortRecording());
      await act(async () => refuse());

      expect(toastsShown()).toEqual([]);
      expect(result.current.isListening).toBe(false);
    });

    it('lets a start that follows the drop ride on the request already open', async () => {
      const { grants, streams } = deferMicrophone();
      const { result } = setup();

      act(() => result.current.externalStartRecording(1));
      act(() => result.current.externalAbortRecording());
      act(() => result.current.externalStartRecording(2));
      await act(async () => grants.forEach((grant) => grant()));

      expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
      expect(FakeMediaRecorder.instances).toHaveLength(1);
      expect(result.current.isListening).toBe(true);
      expect(streams[0].track.stop).not.toHaveBeenCalled();
    });
  });

  /* The recorder had started when the silence monitor failed to build its audio
     graph: the failure toast is the only thing the user is told, so the take must
     end there rather than carry on and upload what it heard afterwards. */
  it('ends the take, microphone and all, when the silence monitor cannot start', async () => {
    global.AudioContext = class {
      constructor() {
        throw new Error('too many audio contexts');
      }
    } as unknown as typeof AudioContext;
    const { result } = setup();

    await start(result.current.externalStartRecording);

    const recorder = FakeMediaRecorder.instances[0];
    expect(recorder.state).toBe('inactive');
    expect(currentTrack.stop).toHaveBeenCalledTimes(1);
    expect(result.current.isListening).toBe(false);
    expect(mockProcessAudio).not.toHaveBeenCalled();
    expect(toastsShown()).toEqual([
      { message: textOf('com_ui_speech_recording_start_error'), status: 'error' },
    ]);
  });

  it('does not settle a discarded take', async () => {
    const { result, onTranscriptionSettled } = setup();
    await start(result.current.externalStartRecording);

    act(() => result.current.externalAbortRecording());

    expect(onTranscriptionSettled).not.toHaveBeenCalled();
  });

  /* The request outlives the composer, so its callback still arrives. */
  it('ignores a transcription that lands after the composer is gone', async () => {
    jest.useFakeTimers();
    const { result, setText, onTranscriptionComplete, unmount } = setup({
      autoSendText: AUTO_SEND_SECONDS,
    });
    await start(result.current.externalStartRecording);

    act(() => unmount());
    act(() =>
      mockProcessAudio.mock.calls[0]?.[1]?.onSuccess?.({ text: 'words nobody is waiting for' }),
    );
    act(() => jest.advanceTimersByTime(AUTO_SEND_SECONDS * 1000));

    expect(setText).not.toHaveBeenCalled();
    expect(onTranscriptionComplete).not.toHaveBeenCalled();
  });
});
