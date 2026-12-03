import { createStorageAtom } from './jotai-utils';

export type SidebarLabelsPreference = 'default' | 'icons' | 'labels';

/** A browser preference, used only when the deployment leaves the layout configurable. */
export const sidebarLabelsAtom = createStorageAtom<SidebarLabelsPreference>(
  'sidebarLabels',
  'default',
);

export function resolveSidebarLabels(
  preference: SidebarLabelsPreference,
  configured?: boolean,
): boolean {
  if (typeof configured === 'boolean') {
    return configured;
  }
  return preference === 'labels';
}
