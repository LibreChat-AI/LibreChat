import type { MouseEvent } from 'react';

/** Keep modified clicks on project links available to the browser. */
export function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** Where the projects list lives. Projects are a workspace section in either sidebar
 *  presentation, so the list and each project keep the same address in both. */
export const PROJECTS_PATH = '/workspace/projects';

const PROJECT_ROUTE = /^\/workspace\/projects\/([^/]+)\/?$/;

/** A project's own page. */
export function projectPath(id: string): string {
  return `${PROJECTS_PATH}/${encodeURIComponent(id)}`;
}

/** A chat shared with a project, read only. */
export const projectChatPath = (projectId: string, chatId: string): string =>
  `${projectPath(projectId)}/chats/${encodeURIComponent(chatId)}`;

/** The project a pathname shows, or `null` on any other page. */
export function projectIdFromPath(pathname: string): string | null {
  const match = PROJECT_ROUTE.exec(pathname);
  if (!match) {
    return null;
  }
  /* A hand-typed address can carry a malformed escape, which names no project. */
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}
