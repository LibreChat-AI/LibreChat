import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ClickUIProvider, PortalProvider } from '@clickhouse/click-ui';
import { isDark, useMediaQuery, usePortalContainer, useTheme } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import { useKeepRootTheme } from './root';
import '../../clickhouse.css';

export type Mode = 'light' | 'dark';

/** The mode of the chat the card is in, with `system` resolved. */
export function useMode(): Mode {
  const { theme } = useTheme();
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)');
  const dark = theme === 'system' ? prefersDark : isDark(theme);
  return dark ? 'dark' : 'light';
}

/**
 * Click UI for one card: its theme, and the element its menus open in. The theme is kept to those
 * two elements, so a page in another mode, or one that runs Click UI itself, stays as it is.
 */
export function Theme({ mode, children }: { mode: Mode; children: ReactNode }): ReactElement {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const container = usePortalContainer() ?? document.body;
  useKeepRootTheme(mode);
  return (
    <div className="ch-root">
      <ClickUIProvider theme={mode} persistTheme={false}>
        <PortalProvider container={portal}>
          <div className="ch-scope" data-cui-theme={mode}>
            {children}
          </div>
          {createPortal(
            <div ref={setPortal} className="ch-scope" data-cui-theme={mode} />,
            container,
          )}
        </PortalProvider>
      </ClickUIProvider>
    </div>
  );
}
