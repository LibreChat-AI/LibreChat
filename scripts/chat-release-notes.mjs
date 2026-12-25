import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../packages/chat/${path}`, import.meta.url), 'utf8');
const { version } = JSON.parse(read('package.json'));
const releases = read('CHANGELOG.md').split(/^## /m).slice(1);
const matches = releases.filter((entry) => entry.split('\n', 1)[0].trim() === version);
const notes = matches[0]?.slice(version.length).trim();
if (matches.length !== 1 || !notes)
  throw new Error(`Expected one non-empty changelog section for ${version}`);
process.stdout.write(`## @librechat/chat ${version}\n\n${notes}\n`);
