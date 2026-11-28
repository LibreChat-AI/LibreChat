import { spawn } from 'child_process';
import { TtsError } from './errors';

/** Runs ffmpeg with `args`, feeding `input` on stdin, and returns stdout. */
export type FfmpegRunner = (args: string[], input: Buffer) => Promise<Buffer>;

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The real runner: `ffmpeg` from PATH, stdin to stdout, no files written. */
export const runFfmpeg: FfmpegRunner = (args, input) =>
  new Promise<Buffer>((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const out: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill();
        return;
      }
      out.push(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 && size <= MAX_OUTPUT_BYTES
        ? resolve(Buffer.concat(out))
        : reject(new Error(`ffmpeg exited with ${code}`)),
    );
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });

async function run(runner: FfmpegRunner, args: string[], input: Buffer): Promise<Buffer> {
  try {
    const output = await runner(args, input);
    if (output.length === 0) {
      throw new Error('empty output');
    }
    return output;
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    throw new TtsError(
      missing ? 'conversion_unavailable' : 'conversion_failed',
      missing
        ? 'ffmpeg is not installed on the server, so WAV cannot be converted to mp3. Choose wav for this model.'
        : 'Converting the speech audio to mp3 failed.',
      { cause: error },
    );
  }
}

/** Converts WAV bytes to mp3 on the server (Gemini returns WAV or PCM, never mp3). */
export const wavToMp3 = (wav: Buffer, runner: FfmpegRunner = runFfmpeg): Promise<Buffer> =>
  run(runner, ['-f', 'wav', '-i', 'pipe:0', '-codec:a', 'libmp3lame', '-q:a', '4', '-f', 'mp3', 'pipe:1'], wav);

/**
 * Joins complete WAV files into one: the PCM data of each is appended under a single new header.
 * WAV files are never concatenated byte for byte. Only 16-bit mono PCM of one sample rate is
 * accepted (what the speech route returns); anything else throws.
 */
export function joinWav(files: readonly Buffer[]): Buffer {
  let rate = 0;
  const data: Buffer[] = [];
  for (const file of files) {
    let at = 12;
    let found = false;
    while (at + 8 <= file.length) {
      const id = file.subarray(at, at + 4).toString('latin1');
      const size = file.readUInt32LE(at + 4);
      if (id === 'fmt ' && at + 8 + 16 <= file.length) {
        const channels = file.readUInt16LE(at + 10);
        const sampleRate = file.readUInt32LE(at + 12);
        const bits = file.readUInt16LE(at + 22);
        if (channels !== 1 || bits !== 16 || (rate && rate !== sampleRate)) {
          throw new TtsError('conversion_failed', 'The WAV parts differ in format and cannot be joined.');
        }
        rate = sampleRate;
      } else if (id === 'data') {
        data.push(file.subarray(at + 8, Math.min(file.length, at + 8 + size)));
        found = true;
        break;
      }
      at += 8 + size + (size % 2);
    }
    if (!found || !rate) {
      throw new TtsError('conversion_failed', 'A WAV part could not be read.');
    }
  }
  const pcm = Buffer.concat(data);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
