#!/usr/bin/env node

import { readdir, readFile } from 'node:fs/promises';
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
  console.error('Usage: validate-locize-download.mjs --base-dir <path> --current-dir <path>');
  process.exit(2);
}

const errors = [];
const placeholderPattern = /\{\{[^{}]+\}\}|\{[^{}]+\}|%[-+0-9.#]*[a-zA-Z]/g;
const pluralSuffixPattern = /_(zero|one|two|few|many|other)$/;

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

async function loadJson(filePath, label) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    errors.push(`${label}: invalid JSON (${error.message})`);
    return null;
  }
}

function flatten(value, prefix = '', output = new Map()) {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, output);
    }
  } else if (prefix) {
    output.set(prefix, value);
  }
  return output;
}

/**
 * i18next passes `count` to every plural form, so a locale may spell it out where English
 * writes the number (`_one`: "1 chat") and omit it where its own grammar does not need it.
 */
function placeholders(value, key) {
  const matches = value.match(placeholderPattern) ?? [];
  const ignoreCount = pluralSuffixPattern.test(key);
  return matches
    .filter((match) => !ignoreCount || match.replace(/\s/g, '') !== '{{count}}')
    .sort()
    .join('\u0000');
}

/** The English file a locale file translates: `de/translation.json` → `en/translation.json`. */
function sourceOf(relative) {
  const [language, ...rest] = relative.split(path.sep);
  return language === 'en' || rest.length === 0 ? null : path.join('en', ...rest);
}

function boundaryWhitespace(value) {
  return [value.match(/^\s*/u)?.[0] ?? '', value.match(/\s*$/u)?.[0] ?? ''].join('\u0000');
}

/**
 * A locale file may lose only the keys whose family English no longer has; without a readable
 * English source it may lose none.
 */
function compareFile(relative, baseValues, currentValues) {
  const inEnglish = familiesOf(relative);
  for (const [key] of baseValues) {
    if (!currentValues.has(key) && (!inEnglish || inEnglish(key))) {
      errors.push(`${relative}: deleted key ${key}`);
    }
  }
}

/** Locize keeps every key English deleted, so a download must not carry one back into a locale. */
function checkFamilies(relative, values) {
  const inEnglish = familiesOf(relative);
  if (!inEnglish) return;
  for (const [key] of values) {
    if (!inEnglish(key)) errors.push(`${relative}: kept key ${key}, which English no longer has`);
  }
}

const [baseFiles, currentFiles] = await Promise.all([jsonFiles(baseDir), jsonFiles(currentDir)]);
const baseSet = new Set(baseFiles);
const currentSet = new Set(currentFiles);
const baselines = new Map(
  await Promise.all(
    baseFiles.map(async (relative) => [
      relative,
      await loadJson(path.join(baseDir, relative), `baseline/${relative}`),
    ]),
  ),
);

/**
 * English as the repository has it, which the workflow restores over the download. A missing or
 * empty English file lets a locale lose nothing.
 */
const families = new Map();
function familiesOf(relative) {
  const source = sourceOf(relative);
  if (source === null) return null;
  if (!families.has(source)) {
    const keys = [...flatten(baselines.get(source) ?? {}).keys()];
    families.set(source, keys.length > 0 ? familyIn(keys) : null);
  }
  return families.get(source);
}

const baselineValuesByFile = new Map();
for (const relative of baseFiles) {
  if (!currentSet.has(relative)) {
    errors.push(`deleted file ${relative}`);
    continue;
  }
  const base = baselines.get(relative);
  const current = await loadJson(path.join(currentDir, relative), `download/${relative}`);
  if (base !== null && current !== null) {
    const baseValues = flatten(base);
    baselineValuesByFile.set(relative, baseValues);
    compareFile(relative, baseValues, flatten(current));
  }
}

const englishRelative = path.join('en', 'translation.json');
if (currentSet.has(englishRelative)) {
  const english = await loadJson(
    path.join(currentDir, englishRelative),
    `download/${englishRelative}`,
  );
  if (english !== null) {
    const englishValues = flatten(english);
    for (const relative of currentFiles) {
      if (relative === englishRelative) continue;
      const locale = await loadJson(path.join(currentDir, relative), `download/${relative}`);
      if (locale === null) continue;
      const values = flatten(locale);
      checkFamilies(relative, values);
      for (const [key, value] of values) {
        const source = englishValues.get(key);
        const baseline = baselineValuesByFile.get(relative)?.get(key);
        const changedSinceBaseline = baseline === undefined || baseline !== value;
        if (changedSinceBaseline && typeof source === 'string' && typeof value === 'string') {
          if (placeholders(source, key) !== placeholders(value, key)) {
            errors.push(`${relative}: placeholder mismatch with English for ${key}`);
          }
          if (value !== value.trim() && boundaryWhitespace(source) !== boundaryWhitespace(value)) {
            errors.push(`${relative}: introduced leading/trailing whitespace for ${key}`);
          }
        }
      }
    }
  }
} else {
  errors.push(`missing required source file ${englishRelative}`);
}

if (errors.length > 0) {
  console.error(`Locize translation validation failed with ${errors.length} issue(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`Locize translation validation passed (${baseSet.size} baseline JSON files checked).`);
