/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';
import useAudioLevels, { frameLevel } from '../levels';

/** A time-domain frame of a sine at the given peak amplitude (0-1). */
const sine = (amplitude: number, length = 1024) =>
  Uint8Array.from({ length }, (_, i) =>
    Math.round(128 + 127 * amplitude * Math.sin((2 * Math.PI * i) / 64)),
  );

describe('frameLevel', () => {
  it('reads silence as an empty bar', () => {
    expect(frameLevel(new Uint8Array(1024).fill(128))).toBe(0);
    expect(frameLevel(new Uint8Array(0))).toBe(0);
  });

  it('draws ordinary speech mid-range rather than as a dot', () => {
    /* Conversational speech peaks around 3-10% of full scale. */
    const quiet = frameLevel(sine(0.03));
    const normal = frameLevel(sine(0.1));
    expect(quiet).toBeGreaterThan(0.3);
    expect(normal).toBeGreaterThan(quiet);
    expect(normal).toBeLessThan(1);
  });

  it('saturates at full scale without exceeding it', () => {
    expect(frameLevel(sine(1))).toBe(1);
  });
});

/**
 * The meter opens a capture of its own, and it lives exactly as long as the take it
 * draws: what matters here is that every capture it opens is let go of, whichever way
 * the take or the audio graph ends. The device and the audio graph are fakes.
 */
class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static failure: Error | null = null;

  state: AudioContextState = 'running';
  close = jest.fn(() => {
    this.state = 'closed';
    return Promise.resolve();
  });
  resume = jest.fn();

  constructor() {
    if (FakeAudioContext.failure != null) {
      throw FakeAudioContext.failure;
    }
    FakeAudioContext.instances.push(this);
  }

  createAnalyser() {
    return {
      fftSize: 0,
      getByteTimeDomainData: (buffer: Uint8Array) => {
        buffer.set(sine(0.1, buffer.length));
      },
    };
  }

  createMediaStreamSource() {
    return { connect: jest.fn() };
  }
}

const makeStream = () => {
  const track = { stop: jest.fn() };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
};

describe('useAudioLevels', () => {
  let getUserMedia: jest.Mock;

  beforeEach(() => {
    FakeAudioContext.instances = [];
    FakeAudioContext.failure = null;
    getUserMedia = jest.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
  });

  const flush = () => act(async () => undefined);

  it('opens one unprocessed capture and lets go of it when dictation ends', async () => {
    const { stream, track } = makeStream();
    getUserMedia.mockResolvedValue(stream);
    const { result, rerender } = renderHook(({ active }) => useAudioLevels(active), {
      initialProps: { active: true },
    });
    await flush();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { autoGainControl: false, noiseSuppression: false, echoCancellation: false },
    });
    expect(result.current()).toBeGreaterThan(0);

    rerender({ active: false });
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
    expect(result.current()).toBeNull();
  });

  it('lets go of its capture when the composer is left mid-take', async () => {
    const { stream, track } = makeStream();
    getUserMedia.mockResolvedValue(stream);
    const { unmount } = renderHook(() => useAudioLevels(true));
    await flush();

    unmount();

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
  });

  it('releases a capture that arrives after dictation already ended', async () => {
    const { stream, track } = makeStream();
    let grant: () => void = () => undefined;
    getUserMedia.mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          grant = () => resolve(stream);
        }),
    );
    const { unmount } = renderHook(() => useAudioLevels(true));

    unmount();
    await act(async () => grant());

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  /* The capture exists only to be drawn. With no audio graph there is no reader, and
     holding the device for the rest of the take would help nothing. */
  it('releases its capture when no audio graph can be built from it', async () => {
    FakeAudioContext.failure = new Error('too many audio contexts');
    const { stream, track } = makeStream();
    getUserMedia.mockResolvedValue(stream);

    const { result } = renderHook(() => useAudioLevels(true));
    await flush();

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(result.current()).toBeNull();
  });

  it('draws a flat trace when the microphone is refused', async () => {
    getUserMedia.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));

    const { result } = renderHook(() => useAudioLevels(true));
    await flush();

    expect(result.current()).toBeNull();
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it('opens nothing while dictation is not active', () => {
    const { result } = renderHook(() => useAudioLevels(false));

    expect(result.current()).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
