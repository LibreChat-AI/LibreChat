import type { AppConfig } from '@librechat/data-schemas';
import { keepsSkillReferences, selectCodeEnvSkillFiles, storesSkillReferences } from './codeEnv';

const config = (codeEnvFiles?: 'all' | 'nonReference') =>
  ({ endpoints: { agents: { skills: { codeEnvFiles } } } }) as unknown as AppConfig;
const markdown = (line: string) => `---\nname: demo\n${line}\n---\nBody`;
const flag = 'code-env-references';

describe('storesSkillReferences', () => {
  it('lets the SKILL.md line win over the setting, in both directions', () => {
    expect(storesSkillReferences({ body: markdown(`${flag}: true`) }, config('nonReference'))).toBe(
      false,
    );
    expect(storesSkillReferences({ body: markdown(`${flag}: false`) }, config('all'))).toBe(true);
    expect(storesSkillReferences({ body: markdown(`${flag}: false`) }, config())).toBe(true);
  });

  it('follows the setting for a skill that declares nothing', () => {
    expect(storesSkillReferences({ body: markdown(`${flag}:`) }, config('all'))).toBe(false);
    expect(storesSkillReferences({ body: markdown('') }, config('nonReference'))).toBe(true);
  });

  it('leaves it to the scripts of the skill when neither decides', () => {
    expect(storesSkillReferences({ body: markdown('') }, undefined)).toBe('scriptless');
    expect(storesSkillReferences({ body: markdown('') }, config())).toBe('scriptless');
  });

  it('reads the stored frontmatter only for a body without a frontmatter block', () => {
    const frontmatter = { [flag]: true };
    expect(storesSkillReferences({ body: 'Body', frontmatter }, config())).toBe(false);
    expect(storesSkillReferences({ body: markdown(''), frontmatter }, config())).toBe('scriptless');
  });
});

describe('keepsSkillReferences', () => {
  it('is false for a skill without files', () => {
    expect(keepsSkillReferences({ body: 'Body', fileCount: 0 }, config())).toBe(false);
    expect(keepsSkillReferences({ body: 'Body', fileCount: 1 }, config())).toBe('scriptless');
  });
});

describe('selectCodeEnvSkillFiles', () => {
  const files = (...paths: string[]) => paths.map((relativePath) => ({ relativePath }));
  const scripted = files('assets/a.png', 'references/data.json', 'scripts/run.py');
  const scriptless = files('assets/scripts/a.js', 'references/data.json');
  const select = (
    list: typeof scripted,
    setting?: 'all' | 'nonReference',
    body = 'Body',
  ): string[] =>
    selectCodeEnvSkillFiles({ body }, list, config(setting)).map((file) => file.relativePath);

  it('uploads references only with a file under the top-level scripts/ by default', () => {
    expect(select(scripted)).toEqual(['assets/a.png', 'references/data.json', 'scripts/run.py']);
    expect(select(scriptless)).toEqual(['assets/scripts/a.js']);
  });

  it('applies the setting whether or not the skill has scripts', () => {
    expect(select(scripted, 'nonReference')).toEqual(['assets/a.png', 'scripts/run.py']);
    expect(select(scriptless, 'all')).toEqual(['assets/scripts/a.js', 'references/data.json']);
  });

  it('applies the SKILL.md line whether or not the skill has scripts', () => {
    expect(select(scripted, undefined, markdown(`${flag}: false`))).toEqual([
      'assets/a.png',
      'scripts/run.py',
    ]);
    expect(select(scriptless, undefined, markdown(`${flag}: true`))).toContain(
      'references/data.json',
    );
  });
});
