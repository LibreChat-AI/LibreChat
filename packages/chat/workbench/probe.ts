import type { Gaps, PageReport, Part, Phase, PhaseReport } from './report.mts';
import type { Entry } from './view.mts';
import { parts } from './report.mts';

/**
 * Counts what React draws, by reading each commit through the hook React offers its developer
 * tools. It needs no change to the package, and it sees every component, so it keeps working
 * when the panel is taken apart and put together differently.
 *
 * Loaded by `index.html` ahead of the page's own script, because React looks for the hook once,
 * when it loads.
 */

/** The fields of React 18's fiber that are read here. */
type Fiber = {
  type: unknown;
  flags: number;
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
  stateNode: unknown;
  actualDuration?: number;
};

type Hook = {
  supportsFiber: boolean;
  renderers: Map<number, unknown>;
  inject(renderer: unknown): number;
  onCommitFiberRoot(id: number, root: { current: Fiber }, ...rest: unknown[]): void;
  onCommitFiberUnmount(): void;
};

declare global {
  interface Window {
    __REACT_DEVTOOLS_GLOBAL_HOOK__?: Hook;
    bench: Probe;
  }
}

/** React's flag for a component whose function ran in this commit. */
const PERFORMED_WORK = 1;
/** How long nothing may be drawn before a view counts as finished. */
const QUIET_MS = 400;
const TOP = 12;

/** The components that begin a part of the panel. Rows are told by their element instead. */
const owners: Record<string, Part> = {
  ChatHistory: 'history',
  AgentPicker: 'header',
  ChatComposer: 'composer',
};

const empty = (): PhaseReport => {
  const count = () => ({ mounts: 0, renders: 0, ms: 0 });
  return {
    commits: 0,
    reactMs: 0,
    settledRows: 0,
    parts: {
      history: count(),
      header: count(),
      composer: count(),
      settled: count(),
      live: count(),
      shell: count(),
    },
    again: {},
  };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** A component's name without its `memo` and `forwardRef` wrappers; `''` for anything else. */
function nameOf(type: unknown): string {
  if (typeof type === 'function') {
    const named = 'displayName' in type && type.displayName ? String(type.displayName) : type.name;
    /* A bundler numbers names it has to keep apart. */
    return (named || 'Anonymous').replace(/\$\d+$/, '');
  }
  if (!isObject(type)) return '';
  return nameOf(type.type ?? type.render);
}

/** The message row this component draws, when the row is all it draws. */
function rowOf(fiber: Fiber): HTMLElement | undefined {
  let at: Fiber | null = fiber;
  while (at) {
    if (at.stateNode instanceof HTMLElement) {
      return at.stateNode.classList.contains('message-render') ? at.stateNode : undefined;
    }
    at = at.child?.sibling ? null : at.child;
  }
  return undefined;
}

const round = (value: number): number => Math.round(value * 10) / 10;

type Start = {
  /** The messages the conversation already holds. */
  saved: string[];
  /** The element whose arrival counts as the first content. */
  content: string;
  /** The page's scenarios, for the measure command. */
  entries: Entry[];
};

export class Probe {
  entries: Entry[] = [];
  private phase: Phase = 'open';
  private readonly counts = new Map<Phase, PhaseReport>();
  private readonly frames: number[] = [];
  private readonly tasks: number[] = [];
  private saved: ReadonlySet<string> = new Set();
  /** The saved rows an earlier commit drew, so that one mounted again is told from a new one. */
  private readonly drawn = new Set<string>();
  private readonly mounted = new Set<string>();
  private content = '';
  private started = 0;
  private firstContent: number | null = null;
  private lastCommit = 0;
  private finished = false;

  constructor() {
    const hook = (window.__REACT_DEVTOOLS_GLOBAL_HOOK__ ??= {
      supportsFiber: true,
      renderers: new Map(),
      inject: () => 1,
      onCommitFiberRoot: () => undefined,
      onCommitFiberUnmount: () => undefined,
    });
    const next = hook.onCommitFiberRoot;
    hook.onCommitFiberRoot = (id, root, ...rest) => {
      this.commit(root.current);
      next.call(hook, id, root, ...rest);
    };
    new PerformanceObserver((list) => {
      for (const { duration } of list.getEntries()) this.tasks.push(duration);
    }).observe({ type: 'longtask', buffered: true });
  }

  /** The page is about to render. */
  start({ saved, content, entries }: Start): void {
    this.saved = new Set(saved);
    this.content = content;
    this.entries = entries;
    this.started = performance.now();
  }

  /** Moves to the next phase of a reply. */
  enter(phase: Phase): void {
    this.phase = phase;
    if (phase === 'stream') this.watchFrames();
  }

  /** Nothing more will be asked of the panel. */
  finish(): void {
    this.finished = true;
    this.lastCommit = performance.now();
  }

  /** Resolves once the view is finished and has stopped drawing. */
  async settled(): Promise<void> {
    while (!this.finished || performance.now() - this.lastCommit < QUIET_MS) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  report(): PageReport {
    return {
      saved: this.saved.size,
      firstContentMs: this.firstContent,
      phases: Object.fromEntries(
        [...this.counts].map(([phase, count]) => [phase, this.rounded(count)]),
      ),
      gaps: this.gaps(),
      longTasks: {
        count: this.tasks.length,
        ms: Math.round(this.tasks.reduce((total, ms) => total + ms, 0)),
      },
      nodes: document.querySelectorAll('*').length,
    };
  }

  private rounded(count: PhaseReport): PhaseReport {
    for (const part of parts) count.parts[part].ms = round(count.parts[part].ms);
    const again = Object.entries(count.again).sort(([, a], [, b]) => b - a);
    return {
      ...count,
      reactMs: round(count.reactMs),
      again: Object.fromEntries(again.slice(0, TOP)),
    };
  }

  private gaps(): Gaps | null {
    const gaps = this.frames.slice(1).map((at, index) => at - this.frames[index]);
    if (gaps.length === 0) return null;
    gaps.sort((a, b) => a - b);
    return {
      frames: gaps.length,
      p95: round(gaps[Math.floor(gaps.length * 0.95)]),
      worst: round(gaps[gaps.length - 1]),
      over50: gaps.filter((gap) => gap > 50).length,
    };
  }

  private watchFrames(): void {
    const tick = (at: number) => {
      if (this.phase !== 'stream') return;
      this.frames.push(at);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  private commit(root: Fiber): void {
    this.lastCommit = performance.now();
    let count = this.counts.get(this.phase);
    if (!count) {
      count = empty();
      this.counts.set(this.phase, count);
    }
    count.commits += 1;
    count.reactMs += root.actualDuration ?? 0;
    const rows = new Set<string>();
    this.walk(root, root.alternate, 'shell', '', count, rows);
    count.settledRows += rows.size;
    for (const row of this.mounted) this.drawn.add(row);
    this.mounted.clear();
    if (this.firstContent == null) this.seekContent();
  }

  private seekContent(): void {
    if (!document.querySelector(this.content)) return;
    this.firstContent = round(performance.now() - this.started);
  }

  /** Follows the branches this commit touched; a child React kept as it was is skipped. */
  private walk(
    fiber: Fiber,
    before: Fiber | null,
    part: Part,
    row: string,
    count: PhaseReport,
    rows: Set<string>,
  ): void {
    const name = nameOf(fiber.type);
    if (name && !row) {
      const element = rowOf(fiber);
      if (element) {
        row = element.id;
        part = this.saved.has(row) ? 'settled' : 'live';
      } else {
        part = owners[name] ?? part;
      }
    }
    let own = fiber.actualDuration ?? 0;
    if (before == null || fiber.child !== before.child) {
      for (let child = fiber.child; child; child = child.sibling) {
        own -= child.actualDuration ?? 0;
        this.walk(child, child.alternate, part, row, count, rows);
      }
    }
    const held = count.parts[part];
    held.ms += Math.max(0, own);
    if (!name || (fiber.flags & PERFORMED_WORK) === 0) return;
    if (before == null) {
      held.mounts += 1;
      if (part !== 'settled') return;
      this.mounted.add(row);
      if (this.drawn.has(row)) rows.add(row);
      return;
    }
    held.renders += 1;
    const key = `${part}/${name}`;
    count.again[key] = (count.again[key] ?? 0) + 1;
    if (part === 'settled') rows.add(row);
  }
}

window.bench = new Probe();
