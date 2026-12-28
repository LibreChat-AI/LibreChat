import { parseSkillAuthoringPath, parseSkillReadPath } from '../markdown';

const file = 'skills/release/references/Prüfliste (2).md';

describe('skill file paths', () => {
  it('reads the files of an installed plugin by the names they came with', () => {
    expect(parseSkillReadPath(file)).toEqual({
      skillName: 'release',
      relativePath: 'references/Prüfliste (2).md',
      displayPath: file,
    });
  });

  it('keeps the plain character set for files to create or edit', () => {
    expect(parseSkillAuthoringPath(file)).toContain('Invalid skill file path');
    expect(parseSkillAuthoringPath('skills/release/references/list.md')).toHaveProperty(
      'relativePath',
      'references/list.md',
    );
  });

  it.each([parseSkillReadPath, parseSkillAuthoringPath])('refuses to leave the skill', (parse) => {
    expect(parse('skills/release/../other/file.md')).toContain('Invalid skill file path');
    expect(parse('skills/release/SKILL.md/file.md')).toContain('Invalid skill file path');
  });

  it.each([parseSkillReadPath, parseSkillAuthoringPath])(
    'takes a bare skill as SKILL.md',
    (parse) => {
      expect(parse('skills/release')).toHaveProperty('relativePath', 'SKILL.md');
    },
  );
});
