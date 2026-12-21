import { Suspense, useMemo, useRef, useState } from 'react';
import type { ExhibitPanel, LibraryArtifact } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import { ReaderPanelContext } from '../state';

const Window = lazyWithRecovery(() => import('./Window'));

/** Nothing is being written in a shared chat, so nothing opens by itself. */
const ignore = (): void => undefined;

/**
 * Lets the rows of a shared chat open the artifacts that were shared with it. Those that were not
 * have no id here and so nothing to open; the server decides about the others each time.
 */
export default function Reader({
  shareId,
  app,
  children,
}: {
  shareId: string;
  /** What this deployment calls itself. */
  app: string;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState<LibraryArtifact | null>(null);
  const row = useRef<Element | null>(null);
  const panel = useMemo<ExhibitPanel>(
    () => ({
      current,
      offer: ignore,
      close: () => setCurrent(null),
      open: (artifact) => {
        row.current = document.activeElement;
        setCurrent(artifact);
      },
    }),
    [current],
  );
  return (
    <ReaderPanelContext.Provider value={panel}>
      {children}
      {current && (
        <Suspense fallback={null}>
          <Window
            app={app}
            shareId={shareId}
            artifact={current}
            onClose={panel.close}
            onClosed={() => {
              if (row.current instanceof HTMLElement) {
                row.current.focus();
              }
            }}
          />
        </Suspense>
      )}
    </ReaderPanelContext.Provider>
  );
}
