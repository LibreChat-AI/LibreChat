import { useEffect, useMemo, useState } from 'react';
import { Alert, cn, Spinner, ToastContext, useClearance } from '@librechat/client';
import type { ContextType, ReactElement, ReactNode } from 'react';
import type { ToastPosition } from '@librechat/client';

type Notice = {
  message: string;
  status: 'error' | 'success' | 'warning' | 'info' | 'loading';
  ms: number;
};

/** The space kept above and below a notice. */
const MARGINS = 16;

/**
 * Shows what LibreChat's components announce as a toast at an edge of the panel. The app draws its
 * toasts over the whole window, which here belongs to the host.
 */
export function NoticeProvider({
  position = 'top-center',
  children,
}: {
  position?: ToastPosition;
  children: ReactNode;
}): ReactElement {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [place, setPlace] = useState<HTMLDivElement | null>(null);
  const value = useMemo(
    (): ContextType<typeof ToastContext> => ({
      showToast({ message, status = 'success', duration }) {
        const ms = duration ?? (status === 'loading' ? Infinity : 3000);
        const next = { message, status, ms };
        setNotice(next);
        return () => setNotice((held) => (held === next ? null : held));
      },
    }),
    [],
  );
  useEffect(() => {
    if (!notice || !Number.isFinite(notice.ms)) return;
    const timer = setTimeout(() => setNotice(null), notice.ms);
    return () => clearTimeout(timer);
  }, [notice]);
  const loading = notice?.status === 'loading';
  const role = notice?.status === 'error' ? 'alert' : 'status';
  const bottom = position.startsWith('bottom');
  const panel = place?.parentElement?.parentElement;
  /** One notice is up at a time, so what it takes up now is all it needs. */
  const size = () => {
    const height = (place?.offsetHeight ?? 0) + MARGINS;
    return { current: height, full: height };
  };
  useClearance(place, bottom && notice != null, size, panel);
  const shown = notice && (
    <div className="relative z-30 h-0 shrink-0">
      <div
        ref={setPlace}
        className={cn(
          'pointer-events-none absolute inset-x-0 flex px-2',
          bottom ? 'bottom-[calc(var(--toast-clearance,0px)_+_0.5rem)]' : 'top-2',
        )}
      >
        <div
          className={cn(
            'bg-surface-canvas pointer-events-auto mx-auto max-w-full rounded-xl',
            position.endsWith('left') && 'sm:ml-0',
            position.endsWith('right') && 'sm:mr-0',
          )}
        >
          {/* One element while the role holds, so a screen reader hears its text change. */}
          <Alert
            key={role}
            role={role}
            variant={notice.status === 'loading' ? 'info' : notice.status}
            icon={loading ? <Spinner className="size-4" /> : undefined}
            elevation="raised"
          >
            {notice.message}
          </Alert>
        </div>
      </div>
    </div>
  );
  return (
    <ToastContext.Provider value={value}>
      {!bottom && shown}
      {children}
      {bottom && shown}
    </ToastContext.Provider>
  );
}
