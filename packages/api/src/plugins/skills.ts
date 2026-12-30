import fs from 'fs';
import path from 'path';
import { DEFAULT_PLUGIN_MAX_LINKED_FILES } from 'librechat-data-provider';
import type { DeploymentSkill } from '~/skills';
import type { PluginDiagnostic } from './types';
import { PLUGIN_SKILLS_DIR, SKILL_MANIFEST_FILE } from './constants';
import { isRegularFile, resolveWithinRoot } from './paths';
import { loadSkillFromDirectory } from '~/skills';

export interface PluginSkillsResult {
  skills: DeploymentSkill[];
  diagnostics: PluginDiagnostic[];
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** How the files of this name are written in the folder, whether or not its disk ignores case. */
async function findSpellings(directory: string, name: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .filter((spelling) => spelling.toLowerCase() === name.toLowerCase());
  } catch {
    return [];
  }
}

/**
 * Agent Plugins §7.1: each immediate child of `skills/` holding a regular
 * `SKILL.md` is one skill. Deeper descendants are never searched, and a skill
 * that fails validation is skipped rather than failing the plugin.
 */
export async function loadPluginSkills(
  realRoot: string,
  pluginName: string,
  maxLinkedFiles: number = DEFAULT_PLUGIN_MAX_LINKED_FILES,
): Promise<PluginSkillsResult> {
  const diagnostics: PluginDiagnostic[] = [];
  const skillsRoot = await resolveWithinRoot(realRoot, PLUGIN_SKILLS_DIR);
  if (skillsRoot === null) {
    return {
      skills: [],
      diagnostics: [
        {
          code: 'path_escape',
          severity: 'warning',
          message: `"${PLUGIN_SKILLS_DIR}/" resolves outside the plugin root; skills were not loaded`,
          location: PLUGIN_SKILLS_DIR,
        },
      ],
    };
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(skillsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { skills: [], diagnostics };
    }
    return {
      skills: [],
      diagnostics: [
        {
          code: 'component_location_invalid',
          severity: 'warning',
          message: `"${PLUGIN_SKILLS_DIR}/" could not be read as a directory`,
          location: PLUGIN_SKILLS_DIR,
        },
      ],
    };
  }

  const skills: DeploymentSkill[] = [];
  const seenNames = new Set<string>();
  const allowance = { left: maxLinkedFiles };
  /** A fixed order, so that a package over the limit always loses the same links. */
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const candidate = path.join(skillsRoot, entry.name);
    if (!(await isDirectory(candidate))) {
      continue;
    }
    const relativeDirectory = `${PLUGIN_SKILLS_DIR}/${entry.name}`;
    const manifestPath = await resolveWithinRoot(
      realRoot,
      path.join(PLUGIN_SKILLS_DIR, entry.name, SKILL_MANIFEST_FILE),
    );
    if (manifestPath === null) {
      diagnostics.push({
        code: 'path_escape',
        severity: 'warning',
        message: `${SKILL_MANIFEST_FILE} resolves outside the plugin root; the skill was skipped`,
        location: relativeDirectory,
      });
      continue;
    }
    const spellings = await findSpellings(candidate, SKILL_MANIFEST_FILE);
    if (spellings.length === 0) {
      continue;
    }
    if (!spellings.includes(SKILL_MANIFEST_FILE)) {
      diagnostics.push({
        code: 'skill_invalid',
        severity: 'warning',
        message: `The file has to be named exactly "${SKILL_MANIFEST_FILE}"; the skill was skipped`,
        location: relativeDirectory,
      });
      continue;
    }
    if (!(await isRegularFile(manifestPath))) {
      continue;
    }

    try {
      const skill = await loadSkillFromDirectory(
        { directory: candidate, relativeDirectory },
        realRoot,
        {
          idNamespace: `plugin-skill:${pluginName}`,
          plugin: pluginName,
          filePolicy: {
            allowance,
            resolveLink: (link) => resolveWithinRoot(realRoot, link),
            onSkip: (relativePath, reason) =>
              diagnostics.push({
                code: 'skill_file_skipped',
                severity: 'warning',
                message: `A file of this skill was left out: ${reason}`,
                location: `${relativeDirectory}/${relativePath}`,
              }),
          },
        },
      );
      if (seenNames.has(skill.name)) {
        diagnostics.push({
          code: 'skill_invalid',
          severity: 'warning',
          message: `Skill "${skill.name}" is declared more than once in this plugin; the later directory was skipped`,
          location: relativeDirectory,
        });
        continue;
      }
      seenNames.add(skill.name);
      skills.push(skill);
    } catch (error) {
      diagnostics.push({
        code: 'skill_invalid',
        severity: 'warning',
        message: error instanceof Error ? error.message : String(error),
        location: relativeDirectory,
      });
    }
  }

  return { skills, diagnostics };
}
