import { useId, useEffect } from 'react';
import { useSetAtom } from 'jotai';
import type { Losses } from './state';
import { reportedLossesAtom } from './state';

/** An open editor says what a reload would take from it, so the notice can say so beside Update. */
export default function useReportLosses({ text, files, quotes }: Losses): void {
  const id = useId();
  const report = useSetAtom(reportedLossesAtom);

  useEffect(() => {
    if (!text && !files && !quotes) {
      return;
    }
    report((reported) => new Map(reported).set(id, { text, files, quotes }));
    return () => report((reported) => new Map([...reported].filter(([editor]) => editor !== id)));
  }, [id, text, files, quotes, report]);
}
