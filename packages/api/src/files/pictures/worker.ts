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

const refused: PictureResult = { ok: false, code: 'INVALID_PICTURE' };

async function run(job: PictureJob, input: Buffer): Promise<PictureResult> {
  let picture: Picture | null;
  switch (job.operation) {
    case 'inspect':
      return { ok: true, facts: await inspectPicture(input, job), changed: false };
    case 'verify':
      picture = await verifyPicture(input, job);
      break;
    case 'change':
      picture = await changePicture(
        input,
        job.passes,
        job.hasOverlay ? await readFile('overlay') : undefined,
      );
      break;
  }
  if (!picture) {
    return refused;
  }
  const changed = picture.buffer !== input;
  if (changed) {
    await writeFile('output', picture.buffer);
  }
  return { ok: true, facts: picture.facts, changed };
}

async function main(): Promise<void> {
  const job: PictureJob = JSON.parse(await readFile('job.json', 'utf8'));
  const result = await run(job, await readFile('input')).catch(() => refused);
  await writeFile('result.json', JSON.stringify(result));
}

void main().then(
  () => process.exit(0),
  () => process.exit(1),
);
