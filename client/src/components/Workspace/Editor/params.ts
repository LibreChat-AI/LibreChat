/** The search params that open the editor dialog beside the sidebar: a skill, one of its
 *  files, or a prompt. The chat's own `?prompt=` pre-fills the composer, so a prompt's id
 *  has a name of its own. */
export const EDITOR_PARAMS = ['skill', 'file', 'promptId'] as const;
