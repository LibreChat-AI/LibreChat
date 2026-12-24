import type { AppConfig } from '@librechat/data-schemas';
import { uploadsSkillReferences } from './codeEnv';

const config = (codeEnvFiles?: 'all' | 'nonReference') =>
  ({ endpoints: { agents: { skills: { codeEnvFiles } } } }) as unknown as AppConfig;
const markdown = (line: string) => `---\nname: demo\n${line}\n---\nBody`;
const flag = 'code-env-references';

describe('uploadsSkillReferences', () => {
  it('lets the SKILL.md line win over the setting, in both directions', () => {
    expect(uploadsSkillReferences({ body: markdown(`${flag}: true`) }, config())).toBe(true);
    expect(uploadsSkillReferences({ body: markdown(`${flag}: false`) }, config('all'))).toBe(false);
  });

  it('follows the setting for a skill that declares nothing', () => {
    expect(uploadsSkillReferences({ body: markdown('') }, undefined)).toBe(false);
    expect(uploadsSkillReferences({ body: markdown(`${flag}:`) }, config('all'))).toBe(true);
  });

  it('reads the stored frontmatter only for a body without a frontmatter block', () => {
    const frontmatter = { [flag]: true };
    expect(uploadsSkillReferences({ body: 'Body', frontmatter }, config())).toBe(true);
    expect(uploadsSkillReferences({ body: markdown(''), frontmatter }, config())).toBe(false);
  });
});
