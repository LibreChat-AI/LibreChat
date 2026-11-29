// Shared rules for the music manifest (music/manifest.json): only CC0 or public domain tracks may
// be bundled. No attribution-required licence (CC BY and the like) is ever accepted.
import { createHash } from 'node:crypto';

export const ALLOWED_LICENCES = ['CC0-1.0', 'PD'];
export const TARGET_LUFS = -16;
export const CATEGORIES = ['calm', 'upbeat', 'cinematic', 'relaxed', 'tense', 'light'];

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Returns a list of problems with one manifest entry (empty when it is fine). */
export function checkEntry(entry, allowed = ALLOWED_LICENCES) {
  const problems = [];
  const name = entry?.id ?? '(no id)';
  if (!entry || typeof entry !== 'object') return ['entry is not an object'];
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(entry.id ?? '')) problems.push(`${name}: bad id`);
  if (!allowed.includes(entry.licence)) {
    problems.push(`${name}: licence ${JSON.stringify(entry.licence)} is not CC0 or public domain`);
  }
  if (!entry.author) problems.push(`${name}: author missing`);
  if (!/^https:\/\//.test(entry.sourceUrl ?? '')) problems.push(`${name}: sourceUrl must be https`);
  if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? '')) problems.push(`${name}: sha256 missing`);
  if (!CATEGORIES.includes(entry.category)) problems.push(`${name}: unknown category`);
  if (!(entry.loopStartSec >= 0)) problems.push(`${name}: loopStartSec missing`);
  if (entry.origin === 'fetched' && !/^https:\/\//.test(entry.downloadUrl ?? '')) {
    problems.push(`${name}: fetched track needs an https downloadUrl`);
  }
  return problems;
}
