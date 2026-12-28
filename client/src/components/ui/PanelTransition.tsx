import { useRef } from 'react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

const ENTER = {
  start: 'motion-safe:slide-in-from-left-2 motion-safe:rtl:slide-in-from-right-2',
  end: 'motion-safe:slide-in-from-right-2 motion-safe:rtl:slide-in-from-left-2',
};

interface PanelTransitionProps {
  /** Changing it mounts a fresh wrapper, so the enter plays again for the panel that took over. */
  id: string;
  children: ReactNode;
  className?: string;
  /** For a switch nested in a panel that already plays its own enter: only a change of `id`
   *  animates, so the first view does not move twice. */
  skipInitial?: boolean;
  /** For a switch between peers (the rail's panels): the next one replaces the last in place. */
  instant?: boolean;
  /** The edge it travels from: the rail's panels arrive from the start, a pane beside the chat from the end. */
  from?: 'start' | 'end';
  /** Keeps the panel mounted, state and all, while something else is shown in its place. */
  hidden?: boolean;
}

/**
 * The one enter motion for a side panel and for a view that replaces another inside it (a
 * rail item's panel, version history over the builder): a fade and a short slide in from the
 * inline start, on the same curve and 200ms as the dialogs. It runs on mount only, so the panel
 * underneath keeps responding while it plays, and reduced motion drops it.
 */
export default function PanelTransition({
  id,
  children,
  className,
  skipInitial = false,
  instant = false,
  from = 'start',
  hidden = false,
}: PanelTransitionProps) {
  const initial = useRef(id);
  const changed = useRef(false);
  if (id !== initial.current) {
    changed.current = true;
  }
  const animate = !instant && (!skipInitial || changed.current);
  return (
    <div
      key={id}
      data-panel-transition=""
      hidden={hidden}
      className={cn(
        animate && [
          'motion-safe:animate-in motion-safe:fade-in-0 ease-(--resize-ease) motion-safe:duration-200 motion-reduce:animate-none',
          ENTER[from],
        ],
        className,
      )}
    >
      {children}
    </div>
  );
}
