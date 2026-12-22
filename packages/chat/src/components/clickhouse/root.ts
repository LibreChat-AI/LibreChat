import { useEffect, useLayoutEffect } from 'react';

const ATTRIBUTE = 'data-cui-theme';

/* Shared by every card on the page, as the element they guard is. */
let hostValue: string | null = null;
/** The cards being cleaned up in this pass, and whether one of them has to put the value back. */
let cleanup: { restores: boolean } | null = null;

const read = () => document.documentElement.getAttribute(ATTRIBUTE);

function restore() {
  if (hostValue == null) {
    document.documentElement.removeAttribute(ATTRIBUTE);
  } else {
    document.documentElement.setAttribute(ATTRIBUTE, hostValue);
  }
}

function capture() {
  if (cleanup == null) {
    hostValue = read();
  }
}

/**
 * Keeps the page's own `<html data-cui-theme>`, or its absence. `ClickUIProvider` sets it to its
 * theme in an effect and removes it when it unmounts, which would recolor a host that runs Click
 * UI itself and, in any other, repaint `<body>`.
 *
 * Call it in the component that renders the provider, with the provider's theme. React runs the
 * provider's effects before this one's, and runs a layout effect, where the host's value is read,
 * before all of them.
 */
export function useKeepRootTheme(mode: string): void {
  useLayoutEffect(() => {
    capture();
    return capture;
  }, [mode]);

  useEffect(() => {
    restore();
    cleanup = null;
    return () => {
      /* Where the theme changes, the provider has already cleaned up and this effect runs again
         next. Where the card unmounts, the provider cleans up after this one, so the value goes
         back once it has. */
      const current = cleanup ?? { restores: false };
      current.restores ||= read() != null;
      if (cleanup != null) {
        return;
      }
      cleanup = current;
      queueMicrotask(() => {
        if (cleanup !== current) {
          return;
        }
        cleanup = null;
        if (current.restores && read() == null) {
          restore();
        }
      });
    };
  }, [mode]);
}
