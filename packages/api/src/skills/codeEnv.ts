import { inferSkillFileCategory } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { parseSkillMarkdown } from './parse';

const REFERENCES_FLAG = 'code-env-references';

interface SkillDefinition {
  body: string;
  frontmatter?: Record<string, unknown>;
}

/**
 * The skill's own `code-env-references` line. SKILL.md decides whenever it has a frontmatter
 * block, because an edit in the UI saves the text without updating the stored `frontmatter`.
 */
function declaredReferences({ body, frontmatter }: SkillDefinition): boolean | undefined {
  const value = (parseSkillMarkdown(body).frontmatter ?? frontmatter)?.[REFERENCES_FLAG];
  if (typeof value === 'boolean') {
    return value;
  }
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return text === 'true' || text === 'false' ? text === 'true' : undefined;
}

/**
 * Whether the files a skill keeps under `references/` stay in skill storage, out of the code
 * environment. `scriptless` means only if the skill has no file under `scripts/`, which takes its
 * file list to tell.
 */
export type StoredReferences = boolean | 'scriptless';

/**
 * SKILL.md decides, then `endpoints.agents.skills.codeEnvFiles`. With neither, references are
 * uploaded for a skill with scripts, which may open them, and otherwise left to `read_file`.
 */
export function storesSkillReferences(
  skill: SkillDefinition,
  config: AppConfig | undefined,
): StoredReferences {
  const declared = declaredReferences(skill);
  if (declared !== undefined) {
    return !declared;
  }
  const setting = config?.endpoints?.agents?.skills?.codeEnvFiles;
  return setting ? setting === 'nonReference' : 'scriptless';
}

/** What to tell the model about a skill's references: nothing (`false`) for one without files. */
export function keepsSkillReferences(
  skill: SkillDefinition & { fileCount?: number },
  config: AppConfig | undefined,
): StoredReferences {
  return (skill.fileCount ?? 0) > 0 && storesSkillReferences(skill, config);
}

/** The files of a skill that belong in the code environment, given all of its files. */
export function selectCodeEnvSkillFiles<T extends { relativePath: string }>(
  skill: SkillDefinition,
  files: T[],
  config: AppConfig | undefined,
): T[] {
  const stored = storesSkillReferences(skill, config);
  const category = (file: T) => inferSkillFileCategory(file.relativePath);
  const uploaded =
    stored === 'scriptless' ? files.some((file) => category(file) === 'script') : !stored;
  return uploaded ? files : files.filter((file) => category(file) !== 'reference');
}
