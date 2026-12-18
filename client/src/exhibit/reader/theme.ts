import { useSyncExternalStore } from 'react';

const root = document.documentElement;

const isDark = (): boolean => root.dataset.theme === 'dark';

/** The script from the host page writes `data-theme`; the theme tokens go by the class. */
const applyTheme = (): void => {
  root.classList.toggle('dark', isDark());
};

function subscribe(notify: () => void): () => void {
  const observer = new MutationObserver(notify);
  observer.observe(root, { attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

export function followTheme(): void {
  applyTheme();
  subscribe(applyTheme);
}

export const useDarkTheme = (): boolean => useSyncExternalStore(subscribe, isDark);
