import { useEffect, useMemo, useState } from 'react';
import { Alert, ToastContext } from '@librechat/client';
import type { ContextType, ReactElement, ReactNode } from 'react';

type Notice = { message: string; status: 'error' | 'success' | 'warning' | 'info'; ms: number };

/**
 * Shows what LibreChat's components announce as a toast at the top of the panel. The app draws its
 * toasts over the whole window, which here belongs to the host.
 */
export function NoticeProvider({ children }: { children: ReactNode }): ReactElement {
  const [notice, setNotice] = useState<Notice | null>(null);
  const value = useMemo(
    (): ContextType<typeof ToastContext> => ({
      showToast({ message, status = 'success', duration = 3000 }) {
        const next = { message, status, ms: duration };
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
  const role = notice?.status === 'error' ? 'alert' : 'status';
  return (
    <ToastContext.Provider value={value}>
      {notice && (
        <div className="relative z-30 h-0 shrink-0">
          <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-center px-2">
            <div className="bg-surface-canvas pointer-events-auto max-w-full rounded-xl">
              {/* One element while the role holds, so a screen reader hears its text change. */}
              <Alert key={role} role={role} variant={notice.status} elevation="raised">
                {notice.message}
              </Alert>
            </div>
          </div>
        </div>
      )}
      {children}
    </ToastContext.Provider>
  );
}
