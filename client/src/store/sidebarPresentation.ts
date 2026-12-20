import { createStorageAtom } from './jotai-utils';

export type SidebarPresentation = 'panel' | 'workspace';

export const sidebarPresentationAtom = createStorageAtom<SidebarPresentation>(
  'sidebarPresentation',
  'workspace',
);

/** The deployment's enforced presentation from the HTML shell, before `/api/config` resolves. */
export function getShellSidebarPresentation(): SidebarPresentation | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const value = window.__LIBRECHAT_CONFIG__?.sidebarPresentation;
  return value === 'panel' || value === 'workspace' ? value : undefined;
}

/** Prefers the caller's resolved `/api/config` answer once available; falls back to the shell bootstrap before that. */
export function resolveConfiguredSidebarPresentation(
  configured?: SidebarPresentation,
  isConfigResolved = configured !== undefined,
): SidebarPresentation | undefined {
  return isConfigResolved ? configured : getShellSidebarPresentation();
}

export function resolveSidebarPresentation(
  preference: SidebarPresentation,
  configured?: SidebarPresentation,
): SidebarPresentation {
  return configured ?? (preference === 'workspace' ? 'workspace' : 'panel');
}
