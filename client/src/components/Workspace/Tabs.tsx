import { AnimatedTabs } from '@librechat/client';
import type { ReactNode } from 'react';

export type WorkspaceTab<T extends string> = { id: T; label: string; icon?: ReactNode };

/**
 * A full page's underline tabs, under the page's bar. The tabs narrow the one list beneath
 * them rather than switch between panels, so the list stays mounted and keeps its place
 * while the underline slides to the chosen tab. A page with one view so far shows no row, and
 * keeps its list in place if a second view arrives, as when an access check comes back.
 */
export default function WorkspaceTabs<T extends string>({
  label,
  tabs,
  selected,
  onSelect,
  children,
}: {
  /** Names the tab list for screen readers, such as the page's name. */
  label: string;
  tabs: WorkspaceTab<T>[];
  selected: T;
  onSelect: (id: T) => void;
  /** The list the tabs filter. */
  children: ReactNode;
}) {
  return (
    <AnimatedTabs
      tabs={tabs}
      selectedId={selected}
      onSelectedIdChange={(id) => {
        const next = tabs.find((tab) => tab.id === id);
        if (next) {
          onSelect(next.id);
        }
      }}
      variant="page"
      tabListProps={{ 'aria-label': label }}
      className="flex min-h-0 flex-1 flex-col"
      tabListClassName={tabs.length < 2 ? 'hidden' : undefined}
      tabPanelClassName="flex min-h-0 flex-1 flex-col"
    >
      {children}
    </AnimatedTabs>
  );
}
