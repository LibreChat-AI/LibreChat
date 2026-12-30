import { RE2JS } from 're2js';
import type { PiiRegexMetrics } from 'librechat-data-provider';

const MAX_CACHE_ENTRIES = 512;
const PROGRAM_METRICS_CACHE = new Map<string, PiiRegexMetrics | null>();
const EMPTY_MATCH_SAMPLES = ['', 'a', '0', ' ', 'a b', 'a\n', '-'] as const;

function matchesEmpty(compiled: RE2JS): boolean {
  for (const sample of EMPTY_MATCH_SAMPLES) {
    const matcher = compiled.matcher(sample);
    while (matcher.find()) {
      if (matcher.end() <= matcher.start()) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Compiles a PII pattern with RE2 to measure its instruction count and whether it can produce a
 * zero-length match on a small set of sample inputs, or returns null when RE2 cannot compile it.
 * The server registers this with `setPiiRegexProgramSizer` so config validation and runtime
 * detectors share the same engine.
 */
export function measurePiiRegex(pattern: string): PiiRegexMetrics | null {
  if (PROGRAM_METRICS_CACHE.has(pattern)) {
    return PROGRAM_METRICS_CACHE.get(pattern) ?? null;
  }
  let metrics: PiiRegexMetrics | null = null;
  let compiled: RE2JS | undefined;
  try {
    compiled = RE2JS.compile(pattern);
    const candidate = compiled.programSize();
    if (Number.isSafeInteger(candidate) && candidate > 0) {
      metrics = {
        programSize: candidate,
        matchesEmpty: matchesEmpty(compiled),
      };
    }
  } catch {
    metrics = null;
  } finally {
    compiled?.reset();
  }
  if (PROGRAM_METRICS_CACHE.size >= MAX_CACHE_ENTRIES) {
    PROGRAM_METRICS_CACHE.clear();
  }
  PROGRAM_METRICS_CACHE.set(pattern, metrics);
  return metrics;
}

/**
 * Size of a PII pattern in RE2 instructions, or null when RE2 cannot compile it.
 */
export function getPiiRegexProgramSize(pattern: string): number | null {
  return measurePiiRegex(pattern)?.programSize ?? null;
}
