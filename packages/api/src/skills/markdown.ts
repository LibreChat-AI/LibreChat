import yaml from 'js-yaml';
import { isDeepStrictEqual } from 'node:util';
import {
  validateSkillBody,
  PACKAGE_PATH_CHARS,
  validateRelativePath,
  validateSkillFrontmatter,
  validateSkillDescription,
  normalizeSkillFrontmatterKeys,
} from '@librechat/data-schemas';
import { SKILL_FILE_PREFIX } from '~/agents/skills';
import { parseFrontmatter } from './import';
import { truncateMiddle } from '~/utils';

export const SKILL_MD = 'SKILL.md';
export const MAX_AUTHORING_BYTES = 10 * 1024 * 1024;

export interface ParsedSkillAuthoringPath {
  skillName: string;
  relativePath: string;
  displayPath: string;
}

export interface ExistingSkillSnapshot {
  name?: string;
  description?: string;
  body?: string;
  frontmatter?: Record<string, unknown>;
  alwaysApply?: boolean;
}

export type SkillMdWriteResolution =
  | {
      status: 'success';
      content: string;
      description: string;
      frontmatter?: Record<string, unknown>;
      alwaysApply?: boolean;
      /** Structured frontmatter parsed from `content`, for invocation hints and content filtering. */
      parsedFrontmatter?: Record<string, unknown>;
    }
  | { status: 'error'; error: string };

function isValidSkillName(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]*$/.test(value);
}

function parseSkillPath(filePath: string, chars?: RegExp): ParsedSkillAuthoringPath | string {
  if (!filePath.startsWith(SKILL_FILE_PREFIX)) {
    return `Only skill file paths are supported. Use "skills/{skillName}/SKILL.md" or "skills/{skillName}/{path}".`;
  }

  const rest = filePath.slice(SKILL_FILE_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  const skillName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const relativePath = slashIdx === -1 ? SKILL_MD : rest.slice(slashIdx + 1) || SKILL_MD;

  if (!isValidSkillName(skillName)) {
    return `Invalid skill name "${skillName}". Skill names must be kebab-case.`;
  }
  if (relativePath !== SKILL_MD && validateRelativePath(relativePath, chars).length > 0) {
    return (
      `Invalid skill file path "${relativePath}". ` +
      'Paths must be relative and cannot contain empty, "." or ".." segments.'
    );
  }

  return {
    skillName,
    relativePath,
    displayPath: `${SKILL_FILE_PREFIX}${skillName}/${relativePath}`,
  };
}

/** Parses the path of a skill file to create or edit. */
export function parseSkillAuthoringPath(filePath: string): ParsedSkillAuthoringPath | string {
  return parseSkillPath(filePath);
}

/** Parses the path of a skill file to read, which may come from an installed plugin. */
export function parseSkillReadPath(filePath: string): ParsedSkillAuthoringPath | string {
  return parseSkillPath(filePath, PACKAGE_PATH_CHARS);
}

export function deriveSkillDescription(body: string, skillName: string): string {
  const fallback = `Use this skill for ${skillName.replace(/-/g, ' ')}.`;
  const headingCandidates: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || /^([-*_])(?:[ \t]*\1){2,}$/.test(trimmed)) {
      continue;
    }
    const withoutMarkdown = trimmed
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[*>-]\s+/, '')
      .trim();
    if (!withoutMarkdown) {
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      headingCandidates.push(withoutMarkdown);
      continue;
    }
    return truncateMiddle(withoutMarkdown.replace(/\s+/g, ' '), 180);
  }
  const heading = headingCandidates[0];
  return heading ? truncateMiddle(heading.replace(/\s+/g, ' '), 180) : fallback;
}

const RECOGNIZED_FRONTMATTER_KEY_LINE =
  /^[ \t]*["']?(?:name|description|when-to-use|allowed-tools|arguments|argument-hint|user-invocable|disable-model-invocation|always-apply|alwaysApply|code-env-references|model|effort|context|agent|paths|shell|version|license|compatibility)["']?[ \t]*:/i;

/**
 * Splits a leading YAML frontmatter block from `SKILL.md` text.
 *
 * A Markdown horizontal rule at the top of a plain file (`----`, bare `---`, `---\n\n# Heading`,
 * `---\n# Heading` without YAML keys, `---\n## Setup\n---`, or two `---` rules with a blank line
 * after the first and plain prose between them) returns `null` so plain skill bodies are stored
 * as written. Broken YAML headers (unclosed headers containing YAML keys, invalid YAML syntax,
 * or non-mapping blocks without a leading blank-line rule) are still surfaced as errors.
 */
export function splitSkillFrontmatter(content: string):
  | {
      block: string;
      body: string;
      /** Each fence stands alone on its line, so every reader finds the same block. */
      isFenced: boolean;
    }
  | { error: string }
  | null {
  const trimmed = content.trimStart();
  // A comment consumes the rest of its line, including trailing spaces.
  if (!/^---(?:[ \t]+#[^\r\n]*|[ \t]*)\r?\n/.test(trimmed)) {
    return null;
  }
  const afterOpening = trimmed.slice(3);
  const closingIdx = afterOpening.indexOf('\n---');
  if (closingIdx === -1) {
    const firstNewline = afterOpening.indexOf('\n');
    const rest = firstNewline === -1 ? '' : afterOpening.slice(firstNewline + 1);
    const lines = rest.split(/\r?\n/);
    const startsWithBlank = /^[ \t]*$/.test(lines[0] ?? '');
    let firstNonEmpty: string | undefined;
    let firstAfterComments: string | undefined;
    for (const line of lines) {
      if (/^[ \t]*$/.test(line)) {
        continue;
      }
      if (firstNonEmpty === undefined) {
        firstNonEmpty = line;
      }
      if (!/^[ \t]*#/.test(line)) {
        firstAfterComments = line;
        break;
      }
    }
    const looksLikeYaml =
      (firstNonEmpty != null &&
        !startsWithBlank &&
        (/^[ \t]*[A-Za-z0-9_.-]+[ \t]*:/.test(firstNonEmpty) ||
          /^[ \t]*["'][A-Za-z0-9_.-]+["'][ \t]*:/.test(firstNonEmpty) ||
          /^[ \t]*[:{[]/.test(firstNonEmpty))) ||
      (firstAfterComments != null && RECOGNIZED_FRONTMATTER_KEY_LINE.test(firstAfterComments));
    return looksLikeYaml
      ? { error: `Invalid ${SKILL_MD} frontmatter: missing closing "---".` }
      : null;
  }
  const block = afterOpening.slice(0, closingIdx);
  const firstNewline = block.indexOf('\n');
  const afterOpenLine = firstNewline === -1 ? '' : block.slice(firstNewline + 1);
  if (block.trim().length > 0) {
    const startsWithBlank = /^[ \t]*\r?\n/.test(afterOpenLine);
    const bodyLines = afterOpenLine.split(/\r?\n/);
    const firstNonEmptyLine = bodyLines.find((line) => !/^[ \t]*$/.test(line));
    const hasRecognizedKey = bodyLines.some((line) => RECOGNIZED_FRONTMATTER_KEY_LINE.test(line));
    const startsWithHeading =
      firstNonEmptyLine != null && /^[ \t]*#{1,6}\s+/.test(firstNonEmptyLine);
    try {
      const parsed = yaml.load(block);
      const isMapping = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed);
      if (!isMapping && (startsWithBlank || startsWithHeading) && !hasRecognizedKey) {
        return null;
      }
    } catch {
      if ((startsWithBlank || startsWithHeading) && !hasRecognizedKey) {
        return null;
      }
      // Invalid YAML syntax inside `--- ... ---` must surface as a header error.
    }
  }
  const afterClosing = afterOpening.slice(closingIdx + '\n---'.length);
  return {
    block,
    body: afterClosing.replace(/^[ \t]*\r?\n/, ''),
    isFenced: /^[ \t]*\r?\n/.test(afterOpening) && /^[ \t]*(?:\r?\n|\r?$)/.test(afterClosing),
  };
}

/**
 * `content` with the front matter text of `stored`, fences included. An automatic edit passes when
 * both blocks read the same as data, which comments and formatting do not show, so the edited text
 * of the block is never stored. A stored block with a malformed fence cannot be kept either: it is
 * written again from its values.
 */
export function keepStoredFrontmatter(stored: string, content: string): string {
  const before = splitSkillFrontmatter(stored);
  const after = splitSkillFrontmatter(content);
  if (before == null || after == null || 'error' in before || 'error' in after) {
    return content;
  }
  if (!before.isFenced) {
    const { frontmatter } = parseStructuredSkillFrontmatter(content);
    return frontmatter ? buildSkillMdContent(frontmatter, after.body) : content;
  }
  const head = stored.slice(0, stored.length - before.body.length);
  const gap = after.body === '' || head.endsWith('\n') ? '' : '\n';
  return `${head}${gap}${after.body}`;
}

export function buildSkillMdContent(frontmatter: Record<string, unknown>, body: string): string {
  if (Object.keys(frontmatter).length === 0) {
    return `---\n---\n${body}`;
  }
  const dumped = yaml.dump(frontmatter, { lineWidth: -1 }).trimEnd();
  return `---\n${dumped}\n---\n${body}`;
}

export function skillNameMismatchError(frontmatterName: string, skillName: string): string {
  return `${SKILL_MD} frontmatter name "${frontmatterName}" must match path skill name "${skillName}". edit_file cannot rename skills; keep the name unchanged or create a new skills/{newName}/SKILL.md.`;
}

/** The end of a line that sets a flag, from its colon on. */
const FLAG_VALUE = /:\s*(["']?)(true|false)\1\s*(?:#.*)?$/i;

/**
 * Whether each boolean setting stands on a plain `key: true` line. Some readers look for the line
 * instead of parsing the YAML, and miss a quoted key, a value on the next line or a `{ }` mapping.
 */
function hasPlainFlags(block: string, frontmatter: Record<string, unknown>): boolean {
  const plain = new Set<string>();
  for (const line of block.split('\n')) {
    const end = FLAG_VALUE.exec(line.trimEnd());
    if (end) {
      plain.add(`${line.slice(0, end.index).trim()}:${end[2]}`.toLowerCase());
    }
  }
  return Object.entries(frontmatter).every(([key, value]) => {
    const flag =
      typeof value === 'boolean' || typeof value === 'string' ? `${value}`.toLowerCase() : '';
    return (flag !== 'true' && flag !== 'false') || plain.has(`${key}:${flag}`.toLowerCase());
  });
}

/** A mapping's top-level keys in lower case, as the skill parser reads them; `undefined` when two
 *  keys fold to the same one, which is then treated as a change. */
function foldKeys(value: unknown): unknown {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const folded: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(folded, lower)) {
      return undefined;
    }
    folded[lower] = entry;
  }
  return folded;
}

/**
 * Whether two frontmatter blocks say the same thing. Byte equality first; otherwise both are
 * parsed and compared as data, so a body edit to a skill whose stored YAML is formatted
 * differently from the writer's output (quoting, spacing, key case, which the parser ignores)
 * is not mistaken for a field change.
 */
export function sameFrontmatter(before: string | null, after: string | null): boolean {
  if (before === after) {
    return true;
  }
  if (before == null || after == null) {
    return false;
  }
  try {
    const a = foldKeys(yaml.load(before));
    const b = foldKeys(yaml.load(after));
    return a !== undefined && b !== undefined && isDeepStrictEqual(a, b);
  } catch {
    return false;
  }
}

export function parseStructuredSkillFrontmatter(
  content: string,
):
  | { frontmatter?: Record<string, unknown>; error?: undefined }
  | { frontmatter?: undefined; error: string } {
  const split = splitSkillFrontmatter(content);
  if (!split || 'error' in split) {
    return {};
  }
  try {
    const parsed = yaml.load(split.block);
    if (parsed == null) {
      return { frontmatter: {} };
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `${SKILL_MD} frontmatter must be a YAML mapping.` };
    }
    const normalized = normalizeSkillFrontmatterKeys(parsed as Record<string, unknown>);
    if ('error' in normalized) {
      return { error: `Invalid ${SKILL_MD} frontmatter: ${normalized.error}` };
    }
    return { frontmatter: normalized.frontmatter };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Invalid ${SKILL_MD} frontmatter: ${message}` };
  }
}

function readFrontmatterDescription(
  structured: Record<string, unknown> | undefined,
  parsed: ReturnType<typeof parseFrontmatter>,
): string | undefined {
  const candidate =
    typeof structured?.description === 'string' ? structured.description : parsed.description;
  return candidate ? candidate : undefined;
}

function readAlwaysApplyValue(
  structured: Record<string, unknown> | undefined,
  parsed: ReturnType<typeof parseFrontmatter>,
): boolean | undefined {
  if (parsed.alwaysApply !== undefined) {
    return parsed.alwaysApply;
  }
  const value = structured?.['always-apply'] ?? structured?.alwaysApply;
  return typeof value === 'boolean' ? value : undefined;
}

function mergeFrontmatter(
  stored: Record<string, unknown> | undefined,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
): Record<string, unknown> {
  const hasStored = stored != null && typeof stored === 'object' && !Array.isArray(stored);
  const normalizedStored = hasStored
    ? (() => {
        const result = normalizeSkillFrontmatterKeys(stored);
        return 'frontmatter' in result ? result.frontmatter : stored;
      })()
    : {};
  const beforeMap = before ?? {};
  const merged: Record<string, unknown> = { ...normalizedStored };
  for (const key of Object.keys(beforeMap)) {
    if (!Object.prototype.hasOwnProperty.call(after, key)) {
      delete merged[key];
    }
  }
  for (const [key, value] of Object.entries(after)) {
    if ((key === 'name' || key === 'description') && value == null) {
      continue;
    }
    const hadBefore = Object.prototype.hasOwnProperty.call(beforeMap, key);
    if (!hadBefore || !isDeepStrictEqual(beforeMap[key], value)) {
      merged[key] = value;
    } else if (!hasStored && !Object.prototype.hasOwnProperty.call(merged, key)) {
      merged[key] = value;
    }
  }
  return merged;
}

function validateFrontmatterName(
  frontmatter: Record<string, unknown>,
  parsed: ReturnType<typeof parseFrontmatter>,
  skillName: string,
  previousFrontmatterName?: string,
): string | null {
  if (
    frontmatter.name !== undefined &&
    frontmatter.name !== null &&
    typeof frontmatter.name !== 'string' &&
    typeof frontmatter.name !== 'number' &&
    typeof frontmatter.name !== 'boolean'
  ) {
    return `Invalid ${SKILL_MD} frontmatter: "name" must be a string.`;
  }
  const frontmatterName =
    typeof frontmatter.name === 'string' ? frontmatter.name : parsed.name || undefined;
  if (
    frontmatterName &&
    frontmatterName !== skillName &&
    frontmatterName !== previousFrontmatterName
  ) {
    return skillNameMismatchError(frontmatterName, skillName);
  }
  return null;
}

/**
 * Validates and prepares a `SKILL.md` write for both new-skill creation and existing-skill edits.
 *
 * Creating a new skill (`existing == null`) ensures a complete YAML header and derives a
 * description when omitted. Editing an existing skill (`existing != null`) stores the text as
 * written (rewriting only malformed fences or non-plain boolean flags so every reader agrees)
 * and keeps the stored name, description, and settings unless the edit itself changes them.
 */
export function resolveSkillMdWrite({
  content,
  skillName,
  existing,
}: {
  content: string;
  skillName: string;
  existing: ExistingSkillSnapshot | null;
}): SkillMdWriteResolution {
  const split = splitSkillFrontmatter(content);
  if (split && 'error' in split) {
    return { status: 'error', error: split.error };
  }

  if (!existing) {
    let normalizedContent = content;
    if (!split) {
      normalizedContent = buildSkillMdContent(
        {
          name: skillName,
          description: deriveSkillDescription(content, skillName),
        },
        content.trimStart(),
      );
    } else {
      const structured = parseStructuredSkillFrontmatter(content);
      if (structured.error) {
        return { status: 'error', error: structured.error };
      }
      const frontmatter = { ...(structured.frontmatter ?? {}) };
      const parsed = parseFrontmatter(content);
      const nameError = validateFrontmatterName(frontmatter, parsed, skillName);
      if (nameError) {
        return { status: 'error', error: nameError };
      }
      const isComplete =
        split.isFenced &&
        typeof frontmatter.name === 'string' &&
        typeof frontmatter.description === 'string' &&
        frontmatter.description !== '' &&
        hasPlainFlags(split.block, frontmatter);
      if (!isComplete) {
        frontmatter.name = skillName;
        const frontmatterDescription = readFrontmatterDescription(frontmatter, parsed);
        frontmatter.description =
          frontmatterDescription || deriveSkillDescription(split.body, skillName);
        normalizedContent = buildSkillMdContent(frontmatter, split.body);
      }
    }

    const parsed = parseFrontmatter(normalizedContent);
    if (!parsed.name || !parsed.description) {
      return {
        status: 'error',
        error: `${SKILL_MD} must include YAML frontmatter with "name" and "description".`,
      };
    }
    if (parsed.name !== skillName) {
      return { status: 'error', error: skillNameMismatchError(parsed.name, skillName) };
    }
    if (parsed.invalidBooleans.length > 0) {
      return {
        status: 'error',
        error: parsed.invalidBooleans
          .map((key) => `"${key}" in ${SKILL_MD} frontmatter must be a boolean`)
          .join('; '),
      };
    }
    const structured = parseStructuredSkillFrontmatter(normalizedContent);
    if (structured.error) {
      return { status: 'error', error: structured.error };
    }
    const description =
      readFrontmatterDescription(structured.frontmatter, parsed) ?? parsed.description;
    return {
      status: 'success',
      content: normalizedContent,
      description,
      ...(structured.frontmatter !== undefined ? { frontmatter: structured.frontmatter } : {}),
      ...(parsed.alwaysApply !== undefined ? { alwaysApply: parsed.alwaysApply } : {}),
      parsedFrontmatter: structured.frontmatter,
    };
  }

  // Editing an existing skill: keep stored name, description, and settings unless changed.
  if (!split) {
    return {
      status: 'success',
      content,
      description: existing.description || deriveSkillDescription(content, skillName),
      alwaysApply: existing.alwaysApply === true,
    };
  }

  const structured = parseStructuredSkillFrontmatter(content);
  if (structured.error) {
    return { status: 'error', error: structured.error };
  }
  const afterFrontmatter = { ...(structured.frontmatter ?? {}) };
  const initialParsed = parseFrontmatter(content);

  const beforeBody = existing.body ?? '';
  const beforeSplit = splitSkillFrontmatter(beforeBody);
  const hasBefore = beforeSplit != null && !('error' in beforeSplit);
  const beforeStructured = hasBefore ? parseStructuredSkillFrontmatter(beforeBody) : {};
  const beforeParsed = hasBefore ? parseFrontmatter(beforeBody) : undefined;
  let beforeName: string | undefined;
  if (hasBefore && beforeParsed) {
    beforeName =
      typeof beforeStructured.frontmatter?.name === 'string'
        ? beforeStructured.frontmatter.name
        : beforeParsed.name || undefined;
  }

  const nameError = validateFrontmatterName(afterFrontmatter, initialParsed, skillName, beforeName);
  if (nameError) {
    return { status: 'error', error: nameError };
  }

  const normalizedContent =
    split.isFenced && hasPlainFlags(split.block, afterFrontmatter)
      ? content
      : buildSkillMdContent(afterFrontmatter, split.body);

  const afterParsed = parseFrontmatter(normalizedContent);
  if (afterParsed.invalidBooleans.length > 0) {
    return {
      status: 'error',
      error: afterParsed.invalidBooleans
        .map((key) => `"${key}" in ${SKILL_MD} frontmatter must be a boolean`)
        .join('; '),
    };
  }
  if (afterParsed.name && afterParsed.name !== skillName && afterParsed.name !== beforeName) {
    return { status: 'error', error: skillNameMismatchError(afterParsed.name, skillName) };
  }

  const frontmatterChanged = !hasBefore || !sameFrontmatter(beforeSplit.block, split.block);

  const beforeDescription =
    hasBefore && beforeParsed
      ? readFrontmatterDescription(beforeStructured.frontmatter, beforeParsed)
      : undefined;
  const afterDescription = readFrontmatterDescription(afterFrontmatter, afterParsed);
  const descriptionChanged = afterDescription != null && afterDescription !== beforeDescription;
  const description = descriptionChanged
    ? afterDescription
    : existing.description || afterDescription || deriveSkillDescription(split.body, skillName);

  const beforeAlwaysApply =
    hasBefore && beforeParsed
      ? readAlwaysApplyValue(beforeStructured.frontmatter, beforeParsed)
      : undefined;
  const afterAlwaysApply = readAlwaysApplyValue(afterFrontmatter, afterParsed);
  let alwaysApply: boolean;
  if (afterAlwaysApply !== undefined && afterAlwaysApply !== beforeAlwaysApply) {
    alwaysApply = afterAlwaysApply;
  } else if (beforeAlwaysApply !== undefined && afterAlwaysApply === undefined) {
    alwaysApply = false;
  } else if (typeof existing.alwaysApply === 'boolean') {
    alwaysApply = existing.alwaysApply;
  } else {
    alwaysApply = afterAlwaysApply ?? false;
  }

  const frontmatter = frontmatterChanged
    ? mergeFrontmatter(existing.frontmatter, beforeStructured.frontmatter, afterFrontmatter)
    : undefined;

  return {
    status: 'success',
    content: normalizedContent,
    description,
    alwaysApply,
    ...(frontmatter !== undefined ? { frontmatter } : {}),
    parsedFrontmatter: afterFrontmatter,
  };
}

/** First error-severity validation issue for a `SKILL.md` body/description/frontmatter payload. */
export function validateSkillMdLimits({
  skillName,
  content,
  description,
  frontmatter,
}: {
  skillName: string;
  content: string;
  description?: string;
  frontmatter?: Record<string, unknown>;
}): string | null {
  const invalid = [
    ...(description !== undefined ? validateSkillDescription(description) : []),
    ...validateSkillBody(content),
    ...(frontmatter !== undefined ? validateSkillFrontmatter(frontmatter) : []),
  ].filter((issue) => issue.severity !== 'warning');
  if (invalid.length === 0) {
    return null;
  }
  return `Invalid ${SKILL_FILE_PREFIX}${skillName}/${SKILL_MD}: ${invalid
    .map((issue) => issue.message)
    .join(' ')}`;
}
