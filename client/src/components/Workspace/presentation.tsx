import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';

/** Lets the existing feature components render their page presentation without duplicating state. */
export const WorkspaceContext = createContext(false);
export const useWorkspace = () => useContext(WorkspaceContext);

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

export function isWorkspaceRoute(pathname: string): boolean {
  return WORKSPACE_ROUTE_PATTERN.test(pathname);
}

export function workspacePanel(pathname: string): string | undefined {
  const match = WORKSPACE_ROUTE_PATTERN.exec(pathname);
  if (match) {
    return match[1];
  }
  if (/^\/projects(?:\/|$)/.test(pathname)) {
    return 'projects';
  }
  if (/^\/skills(?:\/|$)/.test(pathname)) {
    return 'skills';
  }
  if (/^\/prompts(?:\/|$)/.test(pathname)) {
    return 'prompts';
  }
  if (/^\/automations(?:\/|$)/.test(pathname)) {
    return 'automations';
  }
  return undefined;
}
