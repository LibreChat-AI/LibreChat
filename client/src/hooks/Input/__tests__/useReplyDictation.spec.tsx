import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, renderHook } from '@testing-library/react';
import SpeechRecognition from 'react-speech-recognition';
import { claimMicrophone, releaseMicrophone } from '../microphone';
import useReplyDictation from '../useReplyDictation';
import store from '~/store';

/** The real recognizer hook and library run here; only the browser's recognizer is faked. */
jest.mock('react-speech-recognition/lib/NativeSpeechRecognition', () => {
  class FakeSpeechRecognition {
    onend: (() => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;

    start() {}

    addEventListener() {}

    stop() {
      Promise.resolve().then(() => this.onend?.());
    }

    abort() {
      this.stop();
    }
  }
  return {
    __esModule: true,
    default: FakeSpeechRecognition,
    isNative: (recognition: unknown) => recognition === FakeSpeechRecognition,
  };
});

const mockShowToast = jest.fn();
jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('librechat-data-provider/react-query', () => ({
  useGetCustomConfigSpeechQuery: () => ({ data: { sttExternal: false } }),
}));

jest.mock('~/data-provider', () => ({
  useSpeechToTextMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../../useLocalize', () => ({
  __esModule: true,
  default: () => (key: string) => key,
}));

jest.mock('../useGetAudioSettings', () => ({
  __esModule: true,
  default: () => ({ speechToTextEndpoint: 'browser' }),
}));

function hear(transcript: string, isFinal: boolean) {
  const result = Object.assign([{ transcript, confidence: isFinal ? 0.9 : 0 }], { isFinal });
  act(() => {
    SpeechRecognition.getRecognition()?.onresult?.({ resultIndex: 0, results: [result] });
  });
}

function setup(initial = '') {
  let text = initial;
  const field = {
    read: () => text,
    write: jest.fn((value: string) => {
      text = value;
    }),
    submit: jest.fn(() => true),
  };
  const view = renderHook(() => useReplyDictation(field), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.autoTranscribeAudio, true);
          /** Auto Send Text is a setting of the message box. It must not add a reply by itself. */
          set(store.autoSendText, 0);
        }}
      >
        {children}
      </RecoilRoot>
    ),
  });
  const run = (step: 'start' | 'stopToComposer' | 'stopAndSend') =>
    act(async () => view.result.current[step]());
  return { ...view, field, run, text: () => text };
}

describe('useReplyDictation', () => {
  /** What tells the hook that this browser has a recognizer at all. */
  beforeAll(() => {
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: class {} });
  });
  afterAll(() => {
    Reflect.deleteProperty(window, 'SpeechRecognition');
  });
  afterEach(() => mockShowToast.mockClear());

  it('writes what it hears after what was typed, and leaves adding it to the person', async () => {
    const { field, run, text, result } = setup('typed');
    await run('start');
    expect(result.current.active).toBe(true);
    hear('and', false);
    expect(text()).toBe('typed and');
    hear('and spoken', true);
    await run('stopToComposer');
    expect(text()).toBe('typed and spoken');
    expect(result.current.active).toBe(false);
    expect(field.submit).not.toHaveBeenCalled();
  });

  it('adds the reply once the last words are in', async () => {
    const { field, run } = setup();
    await run('start');
    hear('all of', false);
    hear('all of it', true);
    await run('stopAndSend');
    expect(field.submit).toHaveBeenCalledTimes(1);
    expect(field.submit).toHaveBeenCalledWith('all of it');
  });

  it('does not record while the composer does', async () => {
    const composer = {};
    claimMicrophone(composer);
    const { run, result } = setup();
    await run('start');
    expect(result.current.active).toBe(false);
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_speech_in_use' }),
    );
    releaseMicrophone(composer);
    await run('start');
    expect(result.current.active).toBe(true);
    await run('stopToComposer');
  });

  it('leaves the shortcut to dictate to the message box', () => {
    const { result } = setup();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { code: 'KeyL', altKey: true, shiftKey: true }),
      );
    });
    expect(result.current.active).toBe(false);
  });

  /** Last: the library never takes the refusal back within a page. */
  it('says so when the microphone is refused', async () => {
    const { run, result } = setup();
    await run('start');
    await act(async () => {
      const recognition = SpeechRecognition.getRecognition();
      recognition?.onerror?.({ error: 'not-allowed' } as unknown as Event);
    });
    expect(result.current.active).toBe(false);
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_microphone_unavailable' }),
    );
  });
});
