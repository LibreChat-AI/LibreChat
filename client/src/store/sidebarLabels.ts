import { createStorageAtom } from './jotai-utils';

export type SidebarLabelsPreference = 'default' | 'icons' | 'labels';

/** A browser preference, used only when the deployment leaves the layout configurable. */
export const sidebarLabelsAtom = createStorageAtom<SidebarLabelsPreference>(
  'sidebarLabels',
  'labels',
);

/** The deployment's enforced label setting from the HTML shell, before `/api/config` resolves. */
export function getShellSidebarLabels(): boolean | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const value = window.__LIBRECHAT_CONFIG__?.sidebarLabels;
  return typeof value === 'boolean' ? value : undefined;
}

/** Prefers the caller's resolved `/api/config` answer once available; falls back to the shell bootstrap before that. */
export function resolveConfiguredSidebarLabels(
  configured?: boolean,
  isConfigResolved = configured !== undefined,
): boolean | undefined {
  return isConfigResolved ? configured : getShellSidebarLabels();
}

export function resolveSidebarLabels(
  preference: SidebarLabelsPreference,
  configured?: boolean,
): boolean {
  if (typeof configured === 'boolean') {
    return configured;
  }
  /* 'default' and 'labels' both show labels; only an explicit 'icons' choice hides them. */
  return preference !== 'icons';
}
