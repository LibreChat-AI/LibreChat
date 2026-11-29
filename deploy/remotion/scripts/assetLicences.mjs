// Rules for files bundled under public/ and assets/: each needs a manifest entry (assets/manifest.json)
// with a source URL and a licence from the allowed list. Attribution-only or custom licences
// (Lottie Simple License, CC BY, Unsplash, Pixabay and the like) are never bundled.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const ALLOWED_LICENCES = ['CC0-1.0', 'PD', 'OFL-1.1', 'MIT', 'ISC'];

/** Problems with one manifest entry (empty when it is fine). */
export function checkAssetEntry(entry, allowed = ALLOWED_LICENCES) {
  if (!entry || typeof entry !== 'object') return ['entry is not an object'];
  const name = entry.name ?? entry.path ?? '(no name)';
  const problems = [];
  if (!/^(public|assets)\//.test(entry.path ?? '')) problems.push(`${name}: path must start with public/ or assets/`);
  if (!allowed.includes(entry.licence)) problems.push(`${name}: licence ${JSON.stringify(entry.licence)} is not allowed`);
  if (!/^https:\/\//.test(entry.sourceUrl ?? '')) problems.push(`${name}: sourceUrl must be https`);
  return problems;
}

/** Every file under the given roots, as forward-slash paths relative to `root`. */
export function listFiles(root, dirs = ['public', 'assets']) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    for (const name of readdirSync(abs)) {
      const next = `${rel}/${name}`;
      if (statSync(path.join(root, next)).isDirectory()) walk(next);
      else out.push(next);
    }
  };
  for (const dir of dirs) {
    try {
      walk(dir);
    } catch {
      /* the directory does not exist */
    }
  }
  return out.filter((file) => file !== 'assets/manifest.json');
}

/** Files that no entry covers (matched by path prefix). */
export const uncovered = (files, entries) =>
  files.filter((file) => !entries.some((entry) => file.startsWith(entry.path)));
