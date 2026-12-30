import { RE2JS } from 're2js';
import type { PiiRegexMetrics } from 'librechat-data-provider';

const MAX_CACHE_ENTRIES = 512;
const PROGRAM_METRICS_CACHE = new Map<string, PiiRegexMetrics | null>();

const EMPTY_BEGIN_LINE = 1;
const EMPTY_END_LINE = 2;
const EMPTY_BEGIN_TEXT = 4;
const EMPTY_END_TEXT = 8;
const EMPTY_WORD_BOUNDARY = 16;
const EMPTY_NO_WORD_BOUNDARY = 32;

/** Maximal satisfiable RE2 empty-width bitmask after a word character (at end of text). */
const END_WORD_BOUNDARY_MASK = EMPTY_END_LINE | EMPTY_END_TEXT | EMPTY_WORD_BOUNDARY;

/** Satisfiable RE2 empty-width bitmasks before a word character (start of text and start of line). */
const BEGIN_WORD_BOUNDARY_MASKS = [
  EMPTY_BEGIN_LINE | EMPTY_BEGIN_TEXT | EMPTY_WORD_BOUNDARY,
  EMPTY_BEGIN_LINE | EMPTY_WORD_BOUNDARY,
] as const;

const MAX_DFA_STATES = 2_048;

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
  readonly runes?: ArrayLike<number> | null;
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

function isWordRune(cp: number): boolean {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || cp === 95 || (cp >= 97 && cp <= 122);
}

/**
 * Walks leftmost-first epsilon transitions from `startPcs` under `mask`, stopping at the first
 * `MATCH`. `runes` holds every `RUNE` instruction reachable before that `MATCH` (in priority order).
 */
function epsilonClosure(
  { prog, ops }: ProgInspection,
  startPcs: readonly number[],
  mask: number,
): { matched: boolean; runes: number[] } {
  const count = prog.numInst();
  const visited = new Uint8Array(count);
  const stack = [...startPcs];
  const runes: number[] = [];
  while (stack.length > 0) {
    const pc = stack.pop();
    if (pc == null || pc < 0 || pc >= count || visited[pc] !== 0) {
      continue;
    }
    visited[pc] = 1;
    const inst = prog.getInst(pc);
    if (inst.op === ops.MATCH) {
      return { matched: true, runes };
    }
    if (ops.isRuneOp(inst.op)) {
      runes.push(pc);
      continue;
    }
    switch (inst.op) {
      case ops.ALT:
      case ops.ALT_MATCH:
        stack.push(inst.arg, inst.out);
        break;
      case ops.CAPTURE:
      case ops.NOP:
        stack.push(inst.out);
        break;
      case ops.EMPTY_WIDTH:
        if ((inst.arg & ~mask) === 0) {
          stack.push(inst.out);
        }
        break;
      default:
        break;
    }
  }
  return { matched: false, runes };
}

/** Adds exact RE2 simple-fold cycle boundaries for a single case-folded rune instruction. */
function addSimpleFoldBounds(r: number, bounds: Set<number>): void {
  if (r < 0 || r > 0x10ffff) {
    return;
  }
  bounds.add(r);
  bounds.add(r + 1);
  let probe: RE2JS | undefined;
  try {
    /* A negated case-insensitive class forces RE2 to expand every element of the fold cycle. */
    probe = RE2JS.compile(`(?i)[^\\x{${r.toString(16)}}]`);
    const expanded = readProgInspection(probe);
    if (expanded == null) {
      return;
    }
    for (let pc = 0; pc < expanded.prog.numInst(); pc++) {
      const inst = expanded.prog.getInst(pc);
      if (!expanded.ops.isRuneOp(inst.op) || inst.runes == null) {
        continue;
      }
      for (let i = 0; i + 1 < inst.runes.length; i += 2) {
        bounds.add(inst.runes[i]);
        bounds.add(inst.runes[i + 1] + 1);
      }
    }
  } catch {
    if (r >= 65 && r <= 90) {
      bounds.add(r + 32);
      bounds.add(r + 33);
    } else if (r >= 97 && r <= 122) {
      bounds.add(r - 32);
      bounds.add(r - 31);
    }
  } finally {
    probe?.reset();
  }
}

/**
 * Partitions Unicode code points into exact equivalence classes with respect to empty-width
 * assertions (`\n`, ASCII `\w`) and every rune instruction in `prog`, returning one representative
 * code point per class.
 */
function alphabetRepresentatives({ prog, ops }: ProgInspection): number[] {
  const bounds = new Set<number>([0, 10, 11, 48, 58, 65, 91, 95, 96, 97, 123, 0x110000]);
  const count = prog.numInst();
  for (let pc = 0; pc < count; pc++) {
    const inst = prog.getInst(pc);
    if (!ops.isRuneOp(inst.op) || inst.runes == null) {
      continue;
    }
    const { runes } = inst;
    if (runes.length === 1) {
      const r = runes[0];
      if ((inst.arg & 1) !== 0) {
        addSimpleFoldBounds(r, bounds);
      } else if (r >= 0 && r <= 0x10ffff) {
        bounds.add(r);
        bounds.add(r + 1);
      }
    } else {
      for (let i = 0; i + 1 < runes.length; i += 2) {
        bounds.add(runes[i]);
        bounds.add(runes[i + 1] + 1);
      }
    }
  }
  const sorted = [...bounds].filter((b) => b >= 0 && b <= 0x110000).sort((a, b) => a - b);
  const reps: number[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i] < sorted[i + 1]) {
      reps.push(sorted[i]);
    }
  }
  return reps;
}

function stepRunes({ prog }: ProgInspection, runePcs: readonly number[], cp: number): number[] {
  const next = new Set<number>();
  for (const pc of runePcs) {
    const inst = prog.getInst(pc);
    if (inst.matchRune?.(cp) === true) {
      next.add(inst.out);
    }
  }
  return [...next].sort((a, b) => a - b);
}

/**
 * Decides via subset-construction DFA exploration whether some finite string starting with an
 * ASCII word character fails every thread in `higherRunes` (causing RE2 to fall back to the
 * lower-priority zero-length match). Fails closed if the state cap is exceeded.
 */
function canEmptyEscapeHigherPriority(
  inspection: ProgInspection,
  higherRunes: readonly number[],
  reps: readonly number[],
): boolean {
  if (higherRunes.length === 0) {
    return true;
  }
  const seen = new Set<string>();
  const queue: Array<{ pcs: number[]; prevWord: boolean; prevNl: boolean }> = [];
  const enqueue = (pcs: number[], prevWord: boolean, prevNl: boolean): void => {
    const key = `${(prevWord ? 2 : 0) + (prevNl ? 1 : 0)}:${pcs.join(',')}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    queue.push({ pcs, prevWord, prevNl });
  };

  for (const rep of reps) {
    if (!isWordRune(rep)) {
      continue;
    }
    const nextPcs = stepRunes(inspection, higherRunes, rep);
    if (nextPcs.length === 0) {
      return true;
    }
    enqueue(nextPcs, true, false);
  }

  let head = 0;
  while (head < queue.length) {
    if (seen.size > MAX_DFA_STATES) {
      return true;
    }
    const { pcs, prevWord, prevNl } = queue[head++];
    const eofMask =
      (prevNl ? EMPTY_BEGIN_LINE : 0) |
      EMPTY_END_LINE |
      EMPTY_END_TEXT |
      (prevWord ? EMPTY_WORD_BOUNDARY : EMPTY_NO_WORD_BOUNDARY);
    if (!epsilonClosure(inspection, pcs, eofMask).matched) {
      return true;
    }
    for (const rep of reps) {
      const nextWord = isWordRune(rep);
      const nextNl = rep === 10;
      const stepMask =
        (prevNl ? EMPTY_BEGIN_LINE : 0) |
        (nextNl ? EMPTY_END_LINE : 0) |
        (prevWord !== nextWord ? EMPTY_WORD_BOUNDARY : EMPTY_NO_WORD_BOUNDARY);
      const closed = epsilonClosure(inspection, pcs, stepMask);
      if (closed.matched) {
        continue;
      }
      const nextPcs = stepRunes(inspection, closed.runes, rep);
      if (nextPcs.length === 0) {
        return true;
      }
      enqueue(nextPcs, nextWord, nextNl);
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
    if (epsilonClosure(inspection, [inspection.prog.start], END_WORD_BOUNDARY_MASK).matched) {
      return true;
    }
    let reps: number[] | null = null;
    for (const mask of BEGIN_WORD_BOUNDARY_MASKS) {
      const initial = epsilonClosure(inspection, [inspection.prog.start], mask);
      if (!initial.matched) {
        continue;
      }
      if (initial.runes.length === 0) {
        return true;
      }
      if (reps === null) {
        reps = alphabetRepresentatives(inspection);
      }
      if (canEmptyEscapeHigherPriority(inspection, initial.runes, reps)) {
        return true;
      }
    }
    return false;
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
