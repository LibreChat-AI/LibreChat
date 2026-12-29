import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import type { WeekStartDay } from '~/utils/clock';
import { ACTIVITY_PATH, MARKETPLACE_PATH, isPagePath } from './paths';

/** Lets the existing feature components render their page presentation without duplicating state. */
export const WorkspaceContext = createContext(false);
export const useWorkspace = () => useContext(WorkspaceContext);

export const ClockContext = createContext<{ hour12: boolean; weekStartsOn: WeekStartDay }>({
  hour12: false,
  weekStartsOn: 0,
});

/** The page header's action slot, so a section's primary actions sit at its end. */
export const WorkspaceActionsContext = createContext<HTMLElement | null>(null);
/** The page header's search slot, so a section's search leads the bar. */
export const WorkspaceSearchContext = createContext<HTMLElement | null>(null);

/** Renders into the page header when one is mounted, and in place otherwise. */
export function WorkspaceActions({ children }: { children: ReactNode }) {
  const slot = useContext(WorkspaceActionsContext);
  return slot ? createPortal(children, slot) : <>{children}</>;
}

/** Renders into the page header when one is mounted, and in place otherwise. */
export function WorkspaceSearch({ children }: { children: ReactNode }) {
  const slot = useContext(WorkspaceSearchContext);
  return slot ? createPortal(children, slot) : <>{children}</>;
}

const WORKSPACE_ROUTE_PATTERN = /^\/workspace\/([^/]+)\/?$/;
/** One artifact, opened from the library or from a chat. */
const ARTIFACT_ROUTE_PATTERN = /^\/a\/[^/]+\/?$/;
const PROJECTS_ROUTE_PATTERN = /^\/workspace\/projects(?:\/|$)/;
/** Projects, artifacts, Insights and the marketplace are pages in either presentation, so their address
 *  says nothing about it. */
const PAGE_ROUTE_PATTERN = /^\/workspace\/(?:projects|artifacts|insights|marketplace)(?:\/|$)/;

/** A section page that exists only in the full-page workspace presentation. */
export function isWorkspaceRoute(pathname: string): boolean {
  return WORKSPACE_ROUTE_PATTERN.test(pathname) && !PAGE_ROUTE_PATTERN.test(pathname);
}

export function workspacePanel(pathname: string): string | undefined {
  /* The marketplace is a page of its own, not a section, so no rail item is selected on it. */
  if (isPagePath(pathname, MARKETPLACE_PATH)) {
    return undefined;
  }
  const match = WORKSPACE_ROUTE_PATTERN.exec(pathname);
  if (match) {
    return match[1];
  }
  if (PROJECTS_ROUTE_PATTERN.test(pathname)) {
    return 'projects';
  }
  if (/^\/skills(?:\/|$)/.test(pathname)) {
    return 'skills';
  }
  if (/^\/prompts(?:\/|$)/.test(pathname)) {
    return 'prompts';
  }
  if (isPagePath(pathname, ACTIVITY_PATH)) {
    return 'automations';
  }
  if (ARTIFACT_ROUTE_PATTERN.test(pathname)) {
    return 'artifacts';
  }
  return undefined;
}
