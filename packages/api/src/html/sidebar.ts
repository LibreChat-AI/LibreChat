import { injectBootstrapConfig } from './bootstrap';

const SIDEBAR_BOOTSTRAP_SENTINEL = 'data-librechat-sidebar-config="true"';

export type SidebarPresentationConfig = 'panel' | 'workspace';

export interface ConfiguredSidebarSource {
  sidebarPresentation?: SidebarPresentationConfig | null;
  sidebarLabels?: boolean | null;
}

/**
 * Emits the deployment's enforced sidebar presentation and label settings with
 * the HTML shell.
 *
 * The desktop sidebar lays out on its first frame against whether sections open
 * as side panels or workspace pages and whether rail labels are shown; `/api/config`
 * answers those only after the shell has painted. Only explicitly configured values
 * are emitted so leaving a setting unset keeps the browser's own preference in
 * charge. Once `/api/config` resolves, its caller-scoped answer always wins.
 */
export const injectSidebarBootstrap = (
  html: string,
  source?: ConfiguredSidebarSource | null,
): string => {
  const values: Record<string, boolean | string> = {};

  if (source?.sidebarPresentation === 'panel' || source?.sidebarPresentation === 'workspace') {
    values.sidebarPresentation = source.sidebarPresentation;
  }

  if (typeof source?.sidebarLabels === 'boolean') {
    values.sidebarLabels = source.sidebarLabels;
  }

  if (Object.keys(values).length === 0) {
    return html;
  }

  return injectBootstrapConfig(html, {
    sentinel: SIDEBAR_BOOTSTRAP_SENTINEL,
    values,
  });
};
