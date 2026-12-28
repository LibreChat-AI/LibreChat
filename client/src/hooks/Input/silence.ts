/** How long a take waits for speech to start before it ends. */
export const START_SILENCE_MS = 15000;
/** How long a pause ends a take that has heard speech. */
export const END_SILENCE_MS = 3000;

/** Mean square of -55 dBFS: above the noise of a quiet room, below soft speech. */
const FLOOR = 10 ** (-55 / 10);
const WINDOW_SECONDS = 0.05;

/** Variance rather than mean square, so a microphone's constant offset is not read as sound. */
const power = (samples: Float32Array) => {
  let sum = 0;
  let squares = 0;
  for (const sample of samples) {
    sum += sample;
    squares += sample * sample;
  }
  return squares / samples.length - (sum / samples.length) ** 2;
};

/**
 * Whether no 50 ms stretch of a recording rises above the floor. Answers `false` when it cannot
 * tell, so a recording this browser fails to decode is still sent.
 */
export async function isSilent(blob: Blob): Promise<boolean> {
  try {
    const context = new OfflineAudioContext(1, 1, 22050);
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    const size = Math.round(audio.sampleRate * WINDOW_SECONDS);

    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
      const samples = audio.getChannelData(channel);
      for (let start = 0; start < samples.length; start += size) {
        if (power(samples.subarray(start, start + size)) > FLOOR) {
          return false;
        }
      }
    }

    return audio.length > 0;
  } catch {
    return false;
  }
}
