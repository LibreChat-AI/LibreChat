/** Where a prompt's page lives: inside the workspace section on a page, and in the editor
 *  dialog beside the sidebar otherwise, which is a search on whatever route is showing. */
export function promptHref(workspace: boolean, id: string): string {
  return `${workspace ? '/workspace/prompts?prompt=' : '?promptId='}${encodeURIComponent(id)}`;
}
