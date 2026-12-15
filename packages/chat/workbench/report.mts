/**
 * What one view measured. The page fills it in and the measure command stores it, so this module
 * has no dependency and runs in both.
 */

/** Where a reply is. `stream` is the part a reader watches: after it starts, before it is saved. */
export const phases = ['open', 'send', 'stream', 'settle'] as const;
/** The parts of the panel a render is counted under. `settled` rows are the ones already saved. */
export const parts = ['history', 'header', 'composer', 'settled', 'live', 'shell'] as const;

export type Phase = (typeof phases)[number];
export type Part = (typeof parts)[number];

export type Count = {
  /** Components drawn for the first time. */
  mounts: number;
  /** Components drawn again. */
  renders: number;
  /** React's own time in these components, without layout and paint. */
  ms: number;
};

export type PhaseReport = {
  commits: number;
  reactMs: number;
  /** Saved messages drawn again or mounted again, counted once per message and commit. */
  settledRows: number;
  parts: Record<Part, Count>;
  /** The components drawn again most often, as `part/Component`. */
  again: Record<string, number>;
};

export type Gaps = {
  frames: number;
  /** Milliseconds between page frames while the reply streamed. */
  p95: number;
  worst: number;
  over50: number;
};

export type PageReport = {
  /** Messages the conversation held when the page opened it. */
  saved: number;
  /** From the first render to the first message, or to the composer of a new chat. */
  firstContentMs: number | null;
  phases: Partial<Record<Phase, PhaseReport>>;
  gaps: Gaps | null;
  longTasks: { count: number; ms: number };
  nodes: number;
};

export type ViewReport = {
  /** The query string that reproduces the view. */
  url: string;
  /** Missing when the view ended before it could be drawn. */
  screenshot?: string;
  ms: number;
} & (
  | ({ status: 'ok'; heapMb: number } & PageReport)
  | { status: 'timeout' | 'failed'; reason: string }
);

export type RunReport = {
  startedAt: string;
  machine: string;
  /** `partial` until every view was tried; a run cut short leaves it so. */
  status: 'partial' | 'complete';
  ms: number;
  views: Record<string, ViewReport>;
};
