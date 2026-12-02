import { createStorageAtom } from './jotai-utils';

export type SidebarPresentation = 'panel' | 'workspace';

export const sidebarPresentationAtom = createStorageAtom<SidebarPresentation>(
  'sidebarPresentation',
  'panel',
);

export function resolveSidebarPresentation(
  preference: SidebarPresentation,
  configured?: SidebarPresentation,
): SidebarPresentation {
  return configured ?? (preference === 'workspace' ? 'workspace' : 'panel');
}
