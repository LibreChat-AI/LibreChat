import { RE2JS } from 're2js';
import type { PiiRegexMetrics } from 'librechat-data-provider';

const MAX_CACHE_ENTRIES = 512;
const PROGRAM_METRICS_CACHE = new Map<string, PiiRegexMetrics | null>();

/** Maximal satisfiable RE2 empty-width bitmasks that include `EMPTY_WORD_BOUNDARY` (16). */
const WORD_BOUNDARY_MASKS = [1 | 4 | 16, 2 | 8 | 16] as const;

interface ProgOps {
  readonly ALT: number;
  readonly ALT_MATCH: number;
  readonly CAPTURE: number;
  readonly EMPTY_WIDTH: number;
  readonly MATCH: number;
  readonly NOP: number;
}

interface ProgInst {
  readonly op: number;
  readonly out: number;
  readonly arg: number;
  readonly constructor?: Partial<ProgOps>;
}

interface CompiledProg {
  readonly start: number;
  numInst(): number;
  getInst(pc: number): ProgInst;
}

interface ProgInspection {
  readonly prog: CompiledProg;
  readonly ops: ProgOps;
}

function canReachMatchWithoutConsuming(
  { prog, ops }: ProgInspection,
  allowedEmptyMask: number,
): boolean {
  const count = prog.numInst();
  const visited = new Uint8Array(count);
  const stack = [prog.start];
  while (stack.length > 0) {
    const pc = stack.pop();
    if (pc == null || pc < 0 || pc >= count || visited[pc] !== 0) {
      continue;
    }
    visited[pc] = 1;
    const inst = prog.getInst(pc);
    switch (inst.op) {
      case ops.MATCH:
        return true;
      case ops.ALT:
      case ops.ALT_MATCH:
        stack.push(inst.out, inst.arg);
        break;
      case ops.CAPTURE:
      case ops.NOP:
        stack.push(inst.out);
        break;
      case ops.EMPTY_WIDTH:
        if ((inst.arg & ~allowedEmptyMask) === 0) {
          stack.push(inst.out);
        }
        break;
      default:
        break;
    }
  }
  return false;
}

function readProgInspection(compiled: RE2JS): ProgInspection | null {
  const re2 = (compiled as unknown as { re2?: () => { prog?: unknown } }).re2?.();
  const prog = re2?.prog as Partial<CompiledProg> | undefined;
  if (
    prog == null ||
    typeof prog.start !== 'number' ||
    typeof prog.numInst !== 'function' ||
    typeof prog.getInst !== 'function'
  ) {
    return null;
  }
  const count = prog.numInst();
  if (count <= 0) {
    return null;
  }
  const ctor = prog.getInst(0)?.constructor;
  if (
    ctor == null ||
    typeof ctor.ALT !== 'number' ||
    typeof ctor.ALT_MATCH !== 'number' ||
    typeof ctor.CAPTURE !== 'number' ||
    typeof ctor.EMPTY_WIDTH !== 'number' ||
    typeof ctor.MATCH !== 'number' ||
    typeof ctor.NOP !== 'number'
  ) {
    return null;
  }
  return {
    prog: prog as CompiledProg,
    ops: {
      ALT: ctor.ALT,
      ALT_MATCH: ctor.ALT_MATCH,
      CAPTURE: ctor.CAPTURE,
      EMPTY_WIDTH: ctor.EMPTY_WIDTH,
      MATCH: ctor.MATCH,
      NOP: ctor.NOP,
    },
  };
}

function matchesEmpty(compiled: RE2JS, pattern: string): boolean {
  if (compiled.matcher('').find()) {
    return true;
  }
  const inspection = readProgInspection(compiled);
  if (inspection != null) {
    return WORD_BOUNDARY_MASKS.some((mask) => canReachMatchWithoutConsuming(inspection, mask));
  }
  if (!pattern.includes('\\b')) {
    return false;
  }
  for (const probe of ['a', '0', '_', 'ab']) {
    const matcher = compiled.matcher(probe);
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
 * zero-length match, or returns null when RE2 cannot compile it. The server registers this with
 * `setPiiRegexProgramSizer` so config validation and runtime detectors share the same engine.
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
        matchesEmpty: matchesEmpty(compiled, pattern),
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
