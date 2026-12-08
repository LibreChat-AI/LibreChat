#!/usr/bin/env node

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { familyIn } from './i18n.mts';

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  if (!process.argv[index].startsWith('--')) continue;
  args.set(process.argv[index].slice(2), process.argv[index + 1]);
  index += 1;
}

const baseDir = args.get('base-dir');
const currentDir = args.get('current-dir');
if (!baseDir || !currentDir) {
  console.error('Usage: merge-locize-download.mjs --base-dir <path> --current-dir <path>');
  process.exit(2);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function leafCount(value) {
  if (!isObject(value)) return 1;
  return Object.values(value).reduce((count, child) => count + leafCount(child), 0);
}

function mergeValues(base, current) {
  if (!isObject(base) || !isObject(current)) return { value: current, restored: 0 };

  let restored = 0;
  const value = {};
  for (const [key, baseValue] of Object.entries(base)) {
    if (!Object.hasOwn(current, key)) {
      value[key] = baseValue;
      restored += leafCount(baseValue);
      continue;
    }
    const merged = mergeValues(baseValue, current[key]);
    value[key] = merged.value;
    restored += merged.restored;
  }

  for (const [key, currentValue] of Object.entries(current)) {
    if (!Object.hasOwn(base, key)) value[key] = currentValue;
  }

  return { value, restored };
}

function* leaves(value, prefix = '') {
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (isObject(child)) yield* leaves(child, name);
    else yield name;
  }
}

/**
 * Drops the keys whose family English no longer has, adding their names to `dropped`. Locize keeps
 * a key after English deletes it, because the push sync never deletes, so every download brings
 * those keys back for every language.
 */
function prune(value, inEnglish, dropped, prefix = '') {
  if (!isObject(value)) return value;
  const kept = {};
  for (const [key, child] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (!isObject(child)) {
      if (inEnglish(name)) kept[key] = child;
      else dropped.add(name);
      continue;
    }
    const before = dropped.size;
    const pruned = prune(child, inEnglish, dropped, name);
    if (dropped.size === before || Object.keys(pruned).length > 0) kept[key] = pruned;
  }
  return kept;
}

/** The English file a locale file translates: `de/translation.json` → `en/translation.json`. */
function sourceOf(relative) {
  const [language, ...rest] = relative.split(path.sep);
  return language === 'en' || rest.length === 0 ? null : path.join('en', ...rest);
}

async function jsonFiles(directory, relative = '') {
  const entries = await readdir(path.join(directory, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const entryRelative = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...(await jsonFiles(directory, entryRelative)));
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(entryRelative);
  }
  return files;
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function readOptionalJson(filePath) {
  try {
    return await readJson(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

/**
 * English as the repository has it, which the workflow restores over the download after this step.
 * A missing or empty English file drops nothing.
 */
const families = new Map();
async function familiesOf(relative) {
  const source = sourceOf(relative);
  if (source === null) return null;
  if (!families.has(source)) {
    const keys = [...leaves((await readOptionalJson(path.join(baseDir, source))) ?? {})];
    families.set(source, keys.length > 0 ? familyIn(keys) : null);
  }
  return families.get(source);
}

const [baseFiles, currentFiles] = await Promise.all([jsonFiles(baseDir), jsonFiles(currentDir)]);
const baseSet = new Set(baseFiles);
let restored = 0;
let dropped = 0;
let changedFiles = 0;
for (const relative of new Set([...baseFiles, ...currentFiles])) {
  const currentPath = path.join(currentDir, relative);
  const inEnglish = await familiesOf(relative);
  const names = new Set();
  const keep = (value) => (inEnglish ? prune(value, inEnglish, names) : value);
  const current = keep((await readOptionalJson(currentPath)) ?? {});
  const pruned = names.size > 0;
  const base = keep(baseSet.has(relative) ? await readJson(path.join(baseDir, relative)) : {});
  dropped += names.size;

  const merged = mergeValues(base, current);
  if (merged.restored === 0 && !pruned) continue;
  await mkdir(path.dirname(currentPath), { recursive: true });
  await writeFile(currentPath, `${JSON.stringify(merged.value, null, 2)}\n`);
  restored += merged.restored;
  changedFiles += 1;
}

console.log(
  `Preserved ${restored} repository translation value(s) and dropped ${dropped} key(s) English no longer has across ${changedFiles} file(s).`,
);
