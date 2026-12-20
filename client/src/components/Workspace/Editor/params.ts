/** The search params that open the editor dialog beside the sidebar: a skill, one of its
 *  files, or a prompt. The chat's own `?prompt=` pre-fills the composer, so a prompt's id
 *  has a name of its own. */
export const EDITOR_PARAMS = ['skill', 'file', 'promptId'] as const;

/** The route's search with the editor opened on `open`: the route keeps its own params, such
 *  as the chat's `projectId`, and only the editor's are replaced. */
export function withEditor(
  search: string,
  open: Partial<Record<(typeof EDITOR_PARAMS)[number], string | null>>,
): string {
  const params = new URLSearchParams(search);
  for (const key of EDITOR_PARAMS) {
    params.delete(key);
  }
  for (const [key, value] of Object.entries(open)) {
    if (value) {
      params.set(key, value);
    }
  }
  return `?${params.toString()}`;
}
