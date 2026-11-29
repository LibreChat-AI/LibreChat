// Fetches the manifest's third party (origin "fetched") CC0 / public domain tracks at Docker build
// time, verifies each download against its sha256, then loudness-normalises to -16 LUFS and fades
// the tail out. Tracks that are synthesised in this repository need no fetch. Fails the build on a
// licence outside CC0/PD or a hash mismatch. With no fetched entries it does nothing.
//
//   node scripts/fetch-music.mjs [--dry]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGET_LUFS, checkEntry, sha256 } from './musicManifest.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(path.join(root, 'music', 'manifest.json'), 'utf8'));
const dry = process.argv.includes('--dry');

/** ffmpeg filter: loudnorm to -16 LUFS, then a fade out so the clip never ends on a hard cut. */
export const normaliseFilter = (durationSec, fadeOutSec = 2) =>
  `loudnorm=I=${TARGET_LUFS}:TP=-1.5:LRA=11,afade=t=out:st=${Math.max(0, durationSec - fadeOutSec)}:d=${fadeOutSec}`;

async function main() {
  const fetched = manifest.tracks.filter((t) => t.origin === 'fetched');
  const problems = manifest.tracks.flatMap((t) => checkEntry(t, manifest.allowedLicences));
  if (problems.length) throw new Error(problems.join('\n'));
  for (const t of fetched) {
    if (dry) {
      console.log(`would fetch ${t.id} from ${t.downloadUrl}`);
      continue;
    }
    const res = await fetch(t.downloadUrl);
    if (!res.ok) throw new Error(`${t.id}: download failed with ${res.status}`);
    const raw = Buffer.from(await res.arrayBuffer());
    if (sha256(raw) !== t.sha256) throw new Error(`${t.id}: sha256 mismatch, refusing the file`);
    const tmp = path.join(root, 'public', 'music', `.${t.id}.src`);
    const out = path.join(root, 'public', 'music', `${t.id}.mp3`);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(tmp, raw);
    const seconds = Number(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tmp])
        .toString()
        .trim(),
    );
    const args = ['-y', '-v', 'error', '-ss', String(t.loopStartSec ?? 0), '-i', tmp];
    args.push('-af', normaliseFilter(seconds - (t.loopStartSec ?? 0), t.fadeOutSec ?? 2), '-b:a', '160k', `${out}.tmp.mp3`);
    execFileSync('ffmpeg', args);
    renameSync(`${out}.tmp.mp3`, out);
    console.log(`${t.id}: fetched, verified, normalised to ${TARGET_LUFS} LUFS`);
  }
  console.log(`${fetched.length} fetched track(s); ${manifest.tracks.length - fetched.length} synthesised`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
