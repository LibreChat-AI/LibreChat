import { withEditor } from '~/components/Workspace/Editor/params';

/** Where a prompt's page lives: inside the workspace section on a page, and in the editor
 *  dialog beside the sidebar otherwise, which is a search on whatever route is showing; that
 *  route's own `search` is kept. */
export function promptHref(workspace: boolean, id: string, search = ''): string {
  if (!workspace) {
    return withEditor(search, { promptId: id });
  }
  return `/workspace/prompts?prompt=${encodeURIComponent(id)}`;
}
