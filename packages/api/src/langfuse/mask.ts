import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  hasActivePiiPatterns,
  FILTER_PII_STARTER_PATTERNS,
  DEFAULT_PII_REDACTION_MAX_CHARACTERS,
  DEFAULT_PROTECTED_TRACE_MAX_SPAN_CHARACTERS,
} from 'librechat-data-provider';
import type { FilterPiiCustomPatternConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { PatternContentInspectorConfig } from '~/protection/detectors/pattern';
import {
  createPatternContentInspector,
  PatternConfigurationError,
} from '~/protection/detectors/pattern';
import { getPiiRegexProgramSize } from '~/protection/programSize';
import { getSafeErrorMetadata } from '~/utils/errors';
import { normalizeString } from '~/utils/text';

export const TRACE_REDACTION_TEXT = '[CONTENT REDACTED]';

/** A stretch of text to hide, and the kind of thing it is. */
export interface TraceFinding {
  readonly start: number;
  readonly end: number;
  readonly category: string;
}

/**
 * Finds what a trace must not carry. The deployment's PII patterns are the
 * first detector; another one (an email or name recognizer, an external
 * service) implements the same call and is added in `detectorsFor`, with
 * whatever identifies its rules added to the policy key in `build`. A
 * detector that cannot read a text throws, and that text is not exported.
 */
export interface TraceDetector {
  locate(text: string): readonly TraceFinding[] | Promise<readonly TraceFinding[]>;
}

/** Masks a protected chat's trace with one deployment policy. */
export interface TraceMask {
  /** The text the runtime writes where a value could not be scanned. */
  readonly redaction: string;
  /**
   * Called once per exported span. The function it returns is given that
   * span's text values in order and counts what it scans against the span's
   * budget. It rejects when a detector fails; the runtime then replaces the
   * value.
   */
  readonly span: () => (text: string) => Promise<string>;
  /** Masks one value on its own, such as a feedback comment. */
  readonly text: (text: string) => Promise<string>;
}

/** A PII pattern selection as the resolved config holds it, where any field may be missing. */
interface PatternSource {
  readonly starterPatterns?: readonly string[];
  readonly customPatterns?: readonly Partial<FilterPiiCustomPatternConfig>[];
}

/** Matches per value before the value is replaced whole: the most a PII filter may be set to. */
const MAX_MATCHES = 4_096;
/** Shorter values are cheaper to scan again than to look up. */
const CACHE_MIN_CHARACTERS = 256;
/**
 * Scan results kept for the whole process, least recently used out first. An
 * entry is a policy number, a digest and match offsets, never text. Both the
 * entries and the matches they hold are capped, since one value can match
 * thousands of times: about 200 bytes an entry and 60 a match, so some 11 MB
 * at most however many policies share it.
 */
const CACHE_ENTRIES = 16_384;
const CACHE_MATCHES = 131_072;
/** Text scanned on the main thread before other work gets a turn. */
const SLICE_CHARACTERS = 16_384;
/** Compiled pattern sets kept. A deployment has one unless tenants set their own message filter. */
const POLICIES = 32;

const results = new Map<string, readonly TraceFinding[]>();
let matches = 0;
let policies = 0;

function recall(key: string): readonly TraceFinding[] | undefined {
  const findings = results.get(key);
  if (findings != null) {
    results.delete(key);
    results.set(key, findings);
  }
  return findings;
}

function forget(key: string): void {
  matches -= results.get(key)?.length ?? 0;
  results.delete(key);
}

function remember(key: string, findings: readonly TraceFinding[]): void {
  forget(key);
  results.set(key, findings);
  matches += findings.length;
  for (const oldest of results.keys()) {
    if (results.size <= CACHE_ENTRIES && matches <= CACHE_MATCHES) {
      return;
    }
    forget(oldest);
  }
}

let scanned = 0;
let turn: Promise<void> | undefined;

/**
 * Scanning runs on the main thread, which every user's stream on this
 * replica shares. Every span being masked waits here for the same turn of
 * the event loop, so the longest stretch without one is a slice plus a
 * single value, however many spans are in flight.
 */
async function pace(length: number): Promise<void> {
  while (turn != null) {
    await turn;
  }
  scanned += length;
  if (scanned < SLICE_CHARACTERS) {
    return;
  }
  scanned = 0;
  turn = nextTurn().then(() => {
    turn = undefined;
  });
  await turn;
}

/**
 * A pattern the scan cannot run is a pattern the trace was not checked
 * against. The inspector drops one it cannot compile and carries on, which
 * suits a filter; a trace is not exported on those terms.
 */
function complete(pattern: Partial<FilterPiiCustomPatternConfig>): FilterPiiCustomPatternConfig {
  const { id, label, regex } = pattern;
  if (id == null || label == null || regex == null || getPiiRegexProgramSize(regex) == null) {
    throw new PatternConfigurationError('A custom PII pattern is incomplete or does not compile');
  }
  return { ...pattern, id, label, regex };
}

function patternSources(appConfig: AppConfig): PatternContentInspectorConfig[] {
  const sources: (PatternSource | null | undefined)[] = [
    appConfig.messageFilter?.pii,
    ...Object.values(appConfig.filters ?? {}).map((source) => source?.pii),
    appConfig.config?.outputProtection?.assistantText,
    appConfig.config?.outputProtection?.toolText,
  ];
  const active: PatternContentInspectorConfig[] = [];
  for (const source of sources) {
    if (source == null || !hasActivePiiPatterns(source)) {
      continue;
    }
    active.push({
      starterPatterns: source.starterPatterns,
      customPatterns: source.customPatterns?.map(complete),
    });
  }
  return active;
}

/** An omitted selection is the whole built-in catalog. */
function starterIds(sources: readonly PatternContentInspectorConfig[]): string[] {
  const ids = new Set<string>();
  for (const { starterPatterns } of sources) {
    for (const id of starterPatterns ?? FILTER_PII_STARTER_PATTERNS) {
      ids.add(id);
    }
  }
  return [...ids].sort();
}

function customKey(patterns: readonly FilterPiiCustomPatternConfig[]): string {
  return JSON.stringify(
    patterns.map(({ regex, category }) => [regex, category ?? 'custom']).sort(),
  );
}

function patternDetector(config: PatternContentInspectorConfig): TraceDetector {
  const inspector = createPatternContentInspector(config, { linearTime: true });
  return { locate: (text) => inspector.locate(text, MAX_MATCHES) };
}

/**
 * Every pattern any protected source is configured with, since a trace holds
 * all of them at once: messages, instructions, tool arguments and results.
 * Sources that share a pattern set share a detector, and the built-in
 * patterns are scanned once however many sources select them.
 */
function detectorsFor(sources: readonly PatternContentInspectorConfig[]): TraceDetector[] {
  const detectors: TraceDetector[] = [];
  const starter = starterIds(sources);
  if (starter.length > 0) {
    detectors.push(patternDetector({ starterPatterns: starter, customPatterns: [] }));
  }
  const seen = new Set<string>();
  for (const { customPatterns } of sources) {
    if (customPatterns == null || customPatterns.length === 0) {
      continue;
    }
    const key = customKey(customPatterns);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    detectors.push(patternDetector({ starterPatterns: [], customPatterns }));
  }
  return detectors;
}

function merged(findings: readonly TraceFinding[]): TraceFinding[] {
  const sorted = [...findings].sort((left, right) => left.start - right.start);
  const result: TraceFinding[] = [];
  for (const finding of sorted) {
    const previous = result[result.length - 1];
    if (previous == null || finding.start >= previous.end) {
      result.push(finding);
    } else if (finding.end > previous.end) {
      result[result.length - 1] = { ...previous, end: finding.end };
    }
  }
  return result;
}

function replace(text: string, findings: readonly TraceFinding[]): string {
  if (findings.length === 0) {
    return text;
  }
  const parts: string[] = [];
  let offset = 0;
  for (const { start, end, category } of findings) {
    parts.push(text.slice(offset, start), `[${category.toUpperCase()}]`);
    offset = end;
  }
  parts.push(text.slice(offset));
  return parts.join('');
}

function readLimit(value: unknown, fallback: number, maximum: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum
    ? value
    : fallback;
}

function createMask(
  detectors: readonly TraceDetector[],
  redaction: string,
  maxCharacters: number,
  maxSpanCharacters: number,
): TraceMask {
  policies += 1;
  const policy = policies;

  const locate = async (text: string): Promise<TraceFinding[]> => {
    await pace(text.length);
    const findings: TraceFinding[] = [];
    for (const detector of detectors) {
      findings.push(...(await detector.locate(text)));
    }
    return merged(findings);
  };

  /** `budget` is the text this caller may still have scanned; a known value costs none. */
  const mask = async (text: string, budget: { remaining: number }): Promise<string> => {
    if (text.length > maxCharacters) {
      return redaction;
    }
    const key =
      text.length < CACHE_MIN_CHARACTERS
        ? undefined
        : `${policy}:${createHash('sha256').update(text).digest('base64')}`;
    const known = key == null ? undefined : recall(key);
    if (known != null) {
      return replace(text, known);
    }
    if (text.length > budget.remaining) {
      return redaction;
    }
    budget.remaining -= text.length;
    const findings = await locate(text);
    if (key != null) {
      remember(key, findings);
    }
    return replace(text, findings);
  };

  return {
    redaction,
    span: () => {
      const budget = { remaining: maxSpanCharacters };
      return (text) => mask(text, budget);
    },
    text: (text) => mask(text, { remaining: maxCharacters }),
  };
}

const byConfig = new WeakMap<AppConfig, TraceMask | null>();
const byPolicy = new Map<string, TraceMask | null>();
let warned = false;

function prepare(appConfig: AppConfig): TraceMask | null {
  const limits = appConfig.langfuse?.protectedTraces;
  const redaction =
    normalizeString(appConfig.langfuse?.privacy?.redactionText) ?? TRACE_REDACTION_TEXT;
  const maxCharacters = readLimit(
    limits?.maxCharacters,
    DEFAULT_PII_REDACTION_MAX_CHARACTERS,
    262_144,
  );
  const maxSpanCharacters = readLimit(
    limits?.maxSpanCharacters,
    DEFAULT_PROTECTED_TRACE_MAX_SPAN_CHARACTERS,
    16_777_216,
  );
  const sources = patternSources(appConfig);
  const policy = JSON.stringify([
    starterIds(sources),
    sources.map(({ customPatterns }) => customKey(customPatterns ?? [])).sort(),
    redaction,
    maxCharacters,
    maxSpanCharacters,
  ]);
  const cached = byPolicy.get(policy);
  if (cached !== undefined) {
    return cached;
  }
  const detectors = detectorsFor(sources);
  const mask =
    detectors.length > 0
      ? createMask(detectors, redaction, maxCharacters, maxSpanCharacters)
      : null;
  if (byPolicy.size >= POLICIES) {
    const oldest = byPolicy.keys().next().value;
    if (oldest != null) {
      byPolicy.delete(oldest);
    }
  }
  byPolicy.set(policy, mask);
  return mask;
}

/**
 * The same patterns arrive on a new config object whenever the config is
 * resolved again, so the mask and its scan results are kept by what the
 * policy says, not by which object said it.
 */
function build(appConfig: AppConfig): TraceMask | null {
  try {
    return prepare(appConfig);
  } catch (error) {
    if (!warned) {
      warned = true;
      logger.warn(
        '[langfuse] The PII patterns could not be prepared for trace masking; protected chats are not traced',
        getSafeErrorMetadata(error),
      );
    }
    return null;
  }
}

/**
 * The mask for a protected chat's trace, or `undefined` when the deployment
 * has nothing to scan with: no active PII pattern, or one that does not
 * compile. Without a mask a protected chat is not traced.
 */
export function getTraceMask(appConfig: AppConfig | undefined): TraceMask | undefined {
  if (appConfig == null) {
    return undefined;
  }
  let mask = byConfig.get(appConfig);
  if (mask === undefined) {
    mask = build(appConfig);
    byConfig.set(appConfig, mask);
  }
  return mask ?? undefined;
}
