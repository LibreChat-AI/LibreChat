import { useRef } from 'react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

const ENTER = {
  start: 'slide-in-from-left-2 rtl:slide-in-from-right-2',
  end: 'slide-in-from-right-2 rtl:slide-in-from-left-2',
};
const EXIT = {
  start: 'slide-out-to-left-2 rtl:slide-out-to-right-2',
  end: 'slide-out-to-right-2 rtl:slide-out-to-left-2',
};

interface PanelTransitionProps {
  /** Changing it mounts a fresh wrapper, so the enter plays again for the panel that took over. */
  id: string;
  children: ReactNode;
  className?: string;
  /** For a switch nested in a panel that already plays its own enter: only a change of `id`
   *  animates, so the first view does not move twice. */
  skipInitial?: boolean;
  /** The edge it travels from: the rail's panels arrive from the start, a pane beside the chat from the end. */
  from?: 'start' | 'end';
  /** Plays the exit instead of the enter, for a host that holds the panel a moment after it closes. */
  exiting?: boolean;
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
  from = 'start',
  exiting = false,
}: PanelTransitionProps) {
  const initial = useRef(id);
  const changed = useRef(false);
  if (id !== initial.current) {
    changed.current = true;
  }
  const animate = !skipInitial || changed.current;
  return (
    <div
      key={id}
      data-panel-transition=""
      inert={exiting ? '' : undefined}
      className={cn(
        exiting && [
          'motion-safe:animate-out fade-out-0 pointer-events-none ease-(--resize-ease) motion-safe:duration-150 motion-reduce:animate-none',
          EXIT[from],
        ],
        !exiting &&
          animate && [
            'motion-safe:animate-in fade-in-0 ease-(--resize-ease) motion-safe:duration-200 motion-reduce:animate-none',
            ENTER[from],
          ],
        className,
      )}
    >
      {children}
    </div>
  );
}
