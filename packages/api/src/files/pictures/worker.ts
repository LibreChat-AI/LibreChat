/**
 * Works on one picture and ends: the second program of `@librechat/documents`.
 *
 * It takes `job.json`, `input` and, where the job has one, `overlay` from the working directory. It
 * leaves `result.json` there, and `output` when the picture changed. What `./worker` of the
 * documents says about files, processes, the network and limits holds here too.
 */
import { readFile, writeFile } from 'node:fs/promises';
import type { PictureFacts, PicturePass, Picture } from './steps';
import { changePicture, inspectPicture, verifyPicture } from './steps';

export type PictureJob =
  | { operation: 'inspect'; anySize?: boolean }
  | { operation: 'verify'; format?: string; maxBytes?: number }
  | { operation: 'change'; passes: PicturePass[]; hasOverlay?: boolean };

export type PictureResult =
  /** `changed`: the picture is in `output`. Otherwise it is the one that came in. */
  { ok: true; facts: PictureFacts; changed: boolean } | { ok: false; code: 'INVALID_PICTURE' };

async function run(job: PictureJob, input: Buffer): Promise<Picture | null> {
  switch (job.operation) {
    case 'inspect':
      return { buffer: input, facts: await inspectPicture(input, job) };
    case 'verify':
      return verifyPicture(input, job);
    case 'change':
      return changePicture(
        input,
        job.passes,
        job.hasOverlay ? await readFile('overlay') : undefined,
      );
  }
}

async function main(): Promise<void> {
  /* libvips would put the pixels of a large picture into a temporary file, which a host may forbid. */
  process.env.VIPS_DISC_THRESHOLD = '1024g';
  const job: PictureJob = JSON.parse(await readFile('job.json', 'utf8'));
  const input = await readFile('input');
  const picture = await run(job, input).catch(() => null);
  const changed = picture !== null && picture.buffer !== input;
  if (changed) {
    await writeFile('output', picture.buffer);
  }
  const result: PictureResult = picture
    ? { ok: true, facts: picture.facts, changed }
    : { ok: false, code: 'INVALID_PICTURE' };
  await writeFile('result.json', JSON.stringify(result));
}

void main().then(
  () => process.exit(0),
  () => process.exit(1),
);
