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
 * Whether the files a skill keeps under `references/` are uploaded to the code environment with
 * its other files. They are text for the model, which `read_file` serves from skill storage, so
 * only SKILL.md or `endpoints.agents.skills.codeEnvFiles: all` sends them there.
 */
export function uploadsSkillReferences(
  skill: SkillDefinition,
  config: AppConfig | undefined,
): boolean {
  return declaredReferences(skill) ?? config?.endpoints?.agents?.skills?.codeEnvFiles === 'all';
}

/** Whether the skill has files and those under `references/` stay in skill storage. */
export function keepsSkillReferences(
  skill: SkillDefinition & { fileCount?: number },
  config: AppConfig | undefined,
): boolean {
  return (skill.fileCount ?? 0) > 0 && !uploadsSkillReferences(skill, config);
}

/** The files of a skill that belong in the code environment. */
export function selectCodeEnvSkillFiles<T extends { relativePath: string }>(
  skill: SkillDefinition,
  files: T[],
  config: AppConfig | undefined,
): T[] {
  return uploadsSkillReferences(skill, config)
    ? files
    : files.filter((file) => inferSkillFileCategory(file.relativePath) !== 'reference');
}
