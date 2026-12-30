import { RE2JS } from 're2js';
import type { PiiRegexMetrics } from 'librechat-data-provider';

const MAX_CACHE_ENTRIES = 512;
const PROGRAM_METRICS_CACHE = new Map<string, PiiRegexMetrics | null>();

/** Maximal satisfiable RE2 empty-width bitmask after a word character (`END_LINE | END_TEXT | WORD_BOUNDARY`). */
const END_WORD_BOUNDARY_MASK = 2 | 8 | 16;

/** Satisfiable RE2 empty-width bitmasks before a word character (start of text and start of line). */
const BEGIN_WORD_BOUNDARY_MASKS = [1 | 4 | 16, 1 | 16] as const;

/** ASCII `\w` code points (`0-9`, `A-Z`, `_`, `a-z`) that RE2 treats as word runes for `\b`. */
const WORD_CHAR_CODES: readonly number[] = (() => {
  const codes: number[] = [];
  for (let code = 48; code <= 57; code++) codes.push(code);
  for (let code = 65; code <= 90; code++) codes.push(code);
  codes.push(95);
  for (let code = 97; code <= 122; code++) codes.push(code);
  return codes;
})();

interface ProgOps {
  readonly ALT: number;
  readonly ALT_MATCH: number;
  readonly CAPTURE: number;
  readonly EMPTY_WIDTH: number;
  readonly MATCH: number;
  readonly NOP: number;
  isRuneOp(op: number): boolean;
}

interface ProgInst {
  readonly op: number;
  readonly out: number;
  readonly arg: number;
  readonly constructor?: Partial<ProgOps>;
  matchRune?(rune: number): boolean;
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
  startPc: number,
  allowedEmptyMask: number,
): boolean {
  const count = prog.numInst();
  const visited = new Uint8Array(count);
  const stack = [startPc];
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

/** Builds reverse epsilon adjacency lists (`target -> sources`) for transitions valid under `mask`. */
function buildReverseEpsilon({ prog, ops }: ProgInspection, mask: number): number[][] {
  const count = prog.numInst();
  const reverse: number[][] = Array.from({ length: count }, () => []);
  const add = (from: number, to: number): void => {
    if (to >= 0 && to < count) {
      reverse[to].push(from);
    }
  };
  for (let pc = 0; pc < count; pc++) {
    const inst = prog.getInst(pc);
    switch (inst.op) {
      case ops.ALT:
      case ops.ALT_MATCH:
        add(pc, inst.out);
        add(pc, inst.arg);
        break;
      case ops.CAPTURE:
      case ops.NOP:
        add(pc, inst.out);
        break;
      case ops.EMPTY_WIDTH:
        if ((inst.arg & ~mask) === 0) {
          add(pc, inst.out);
        }
        break;
      default:
        break;
    }
  }
  return reverse;
}

/** Marks every instruction that can reach one of `seeds` via reverse epsilon edges in O(V + E). */
function propagateReverse(reverse: readonly (readonly number[])[], seeds: number[]): Uint8Array {
  const reachable = new Uint8Array(reverse.length);
  const stack = [...seeds];
  for (const seed of seeds) {
    if (seed >= 0 && seed < reachable.length) {
      reachable[seed] = 1;
    }
  }
  while (stack.length > 0) {
    const pc = stack.pop();
    if (pc == null) {
      continue;
    }
    for (const prev of reverse[pc]) {
      if (reachable[prev] === 0) {
        reachable[prev] = 1;
        stack.push(prev);
      }
    }
  }
  return reachable;
}

/**
 * Checks whether a zero-width match is reachable under a start-of-word mask (`preMask`) for at
 * least one next word character, respecting RE2 leftmost-first `ALT` priority so greedy branches
 * that unconditionally consume the next word character (such as `^\b\w*`) shadow their empty
 * fallback branch. Runs in O(N) per word character via reverse-epsilon propagation.
 */
function canReachEmptyAtBeginWord(
  inspection: ProgInspection,
  preMask: number,
  matchAfterConsume: Uint8Array,
): boolean {
  const { prog, ops } = inspection;
  const count = prog.numInst();
  const reversePre = buildReverseEpsilon(inspection, preMask);
  const runePcs: number[] = [];
  for (let pc = 0; pc < count; pc++) {
    const inst = prog.getInst(pc);
    if (
      ops.isRuneOp(inst.op) &&
      inst.out >= 0 &&
      inst.out < count &&
      matchAfterConsume[inst.out] === 1
    ) {
      runePcs.push(pc);
    }
  }

  for (const charCode of WORD_CHAR_CODES) {
    const seeds: number[] = [];
    for (const pc of runePcs) {
      if (prog.getInst(pc).matchRune?.(charCode) === true) {
        seeds.push(pc);
      }
    }
    const consumes = propagateReverse(reversePre, seeds);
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
          stack.push(inst.out);
          if (inst.out < 0 || inst.out >= count || consumes[inst.out] === 0) {
            stack.push(inst.arg);
          }
          break;
        case ops.CAPTURE:
        case ops.NOP:
          stack.push(inst.out);
          break;
        case ops.EMPTY_WIDTH:
          if ((inst.arg & ~preMask) === 0) {
            stack.push(inst.out);
          }
          break;
        default:
          break;
      }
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
  const sample = prog.getInst(0);
  const ctor = sample?.constructor;
  if (
    ctor == null ||
    typeof sample.matchRune !== 'function' ||
    typeof ctor.ALT !== 'number' ||
    typeof ctor.ALT_MATCH !== 'number' ||
    typeof ctor.CAPTURE !== 'number' ||
    typeof ctor.EMPTY_WIDTH !== 'number' ||
    typeof ctor.MATCH !== 'number' ||
    typeof ctor.NOP !== 'number' ||
    typeof ctor.isRuneOp !== 'function'
  ) {
    return null;
  }
  const isRuneOp = ctor.isRuneOp.bind(ctor);
  return {
    prog: prog as CompiledProg,
    ops: {
      ALT: ctor.ALT,
      ALT_MATCH: ctor.ALT_MATCH,
      CAPTURE: ctor.CAPTURE,
      EMPTY_WIDTH: ctor.EMPTY_WIDTH,
      MATCH: ctor.MATCH,
      NOP: ctor.NOP,
      isRuneOp,
    },
  };
}

function matchesEmpty(compiled: RE2JS, pattern: string): boolean {
  if (compiled.matcher('').find()) {
    return true;
  }
  const inspection = readProgInspection(compiled);
  if (inspection != null) {
    if (canReachMatchWithoutConsuming(inspection, inspection.prog.start, END_WORD_BOUNDARY_MASK)) {
      return true;
    }
    const matchingBeginMasks = BEGIN_WORD_BOUNDARY_MASKS.filter((mask) =>
      canReachMatchWithoutConsuming(inspection, inspection.prog.start, mask),
    );
    if (matchingBeginMasks.length === 0) {
      return false;
    }
    const { prog, ops } = inspection;
    const matchSeeds: number[] = [];
    for (let pc = 0; pc < prog.numInst(); pc++) {
      if (prog.getInst(pc).op === ops.MATCH) {
        matchSeeds.push(pc);
      }
    }
    const matchAfterConsume = propagateReverse(buildReverseEpsilon(inspection, 0), matchSeeds);
    return matchingBeginMasks.some((mask) =>
      canReachEmptyAtBeginWord(inspection, mask, matchAfterConsume),
    );
  }
  if (!pattern.includes('\\b')) {
    return false;
  }
  for (const probe of ['a', '0', '_', 'ab', '\na', 'a!']) {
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
