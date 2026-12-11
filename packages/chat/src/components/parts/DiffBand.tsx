import type { ReactNode, ReactElement } from 'react';
import type { ParsedDiff } from './DiffView';
import DiffView from './DiffView';

/**
 * A change set edge to edge into a card: a caption naming the file with the signed counts at its
 * far end, then the inset diff. The review card draws a skill edit with it, and the skill pages
 * draw a suggestion or a revision the same way.
 */
export default function DiffBand({
  file,
  parsed,
  localize,
  label,
  bare = false,
  children,
}: {
  file: string;
  parsed: ParsedDiff;
  localize: (key: 'com_ui_diff_stats', values: Record<string, number>) => string;
  /** What the change is, said to screen readers only; the caption shows the file. */
  label?: string;
  /** Drops the band's top and bottom rules, for a page that separates its rows by space. */
  bare?: boolean;
  /** Notes under the diff, such as a truncation notice. */
  children?: ReactNode;
}): ReactElement {
  return (
    <div className={bare ? undefined : 'border-border-medium border-y'}>
      <div className="text-text-secondary flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 pt-2 pb-1 text-xs">
        {label != null && <span className="sr-only">{label}</span>}
        <bdi className="min-w-0 font-medium wrap-anywhere">{file}</bdi>
        {/* The signed counts read left to right in every locale; the wrapper keeps the row's own
            direction, so they still sit at its far end. */}
        <span className="ms-auto tabular-nums" aria-hidden="true">
          <span dir="ltr" className="flex gap-1.5">
            <span className="text-status-success">+{parsed.additions}</span>
            <span className="text-status-error">-{parsed.deletions}</span>
          </span>
        </span>
        <span className="sr-only">
          {localize('com_ui_diff_stats', { 0: parsed.additions, 1: parsed.deletions })}
        </span>
      </div>
      <DiffView parsed={parsed} frame="inset" />
      {children}
    </div>
  );
}
