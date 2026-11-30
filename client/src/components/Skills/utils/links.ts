import { useWorkspace } from '~/components/Workspace/presentation';

/** The id the page uses for a skill that is not stored yet. */
export const NEW_SKILL = 'new';

/** Where a skill's page lives: inside the workspace section on a page, and in the editor
 *  dialog beside the sidebar otherwise, which is a search on whatever route is showing.
 *  Both keep the open file in `?file=`. */
export function skillHref(workspace: boolean, id: string, file?: string | null): string {
  const base = `${workspace ? '/workspace/skills' : ''}?skill=${encodeURIComponent(id)}`;
  if (!file) {
    return base;
  }
  return `${base}&file=${encodeURIComponent(file)}`;
}

/** The skills list the page's back control returns to. */
export function skillsListHref(workspace: boolean): string {
  return workspace ? '/workspace/skills' : '/skills';
}

/** `skillHref` for the presentation the component renders in. */
export function useSkillHref() {
  const workspace = useWorkspace();
  return (id: string, file?: string | null) => skillHref(workspace, id, file);
}
