import { useLayoutEffect, useRef } from 'react';
import type { ComponentProps } from 'react';
import { RowHead } from '~/components/Workspace/Page/Section';
import { useLocalize } from '~/hooks';

export function AddLabel({ label }: { label: string }) {
  const localize = useLocalize();
  return (
    <>
      <span data-add-full="">{label}</span>
      <span data-add-short="">{localize('com_ui_add')}</span>
    </>
  );
}

/** Fit translated actions to the actual heading, including optional connections and help. */
export default function ActionHead(props: ComponentProps<typeof RowHead>) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current;
    const row = host?.firstElementChild;
    if (!host || !row) return;

    const fit = () => {
      if (!row.clientWidth) return;
      for (const size of ['full', 'short', 'compact', 'stack', 'icons']) {
        host.dataset.agentActions = size;
        if (row.scrollWidth <= row.clientWidth) break;
      }
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    for (const child of row.children) observer.observe(child);
    return () => observer.disconnect();
  }, [props.children, props.label]);
  return (
    <div ref={ref} data-agent-actions="full" className="-me-2">
      <RowHead {...props} />
    </div>
  );
}
