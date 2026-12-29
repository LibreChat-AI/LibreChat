import { parseSkillAuthoringPath, parseSkillReadPath, resolveSkillMdWrite } from '../markdown';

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

describe('yes/no settings of an edited skill', () => {
  /** What is stored for a new text. Without a plain line for each setting it is written anew. */
  const write = (block: string) => {
    const content = `---\n${block}\n---\n\n# Demo\n`;
    const existing = { name: 'demo', description: 'Demo.', body: content };
    const result = resolveSkillMdWrite({ content, skillName: 'demo', existing });
    return result.status === 'success' && result.content === content ? 'kept' : result.status;
  };
  const head = 'name: demo\ndescription: Demo.\n';

  it.each([
    ['a plain line', 'user-invocable: true'],
    ['a value in double quotes', 'user-invocable: "true"'],
    ['a value in single quotes', "user-invocable: 'true'"],
    ['a comment', 'user-invocable: true # note: false'],
    ['capitals', 'user-invocable: TRUE'],
    ['a space before the colon', 'user-invocable : true'],
    ['a colon in the name', 'custom:flag: true'],
  ])('keeps the text with %s', (_name, line) => {
    expect(write(head + line)).toBe('kept');
  });

  it.each([
    ['a value on the next line', 'user-invocable:\n  true'],
    ['a quoted name', '"user-invocable": true'],
    ['a mapping in braces', 'other: { user-invocable: true }\nuser-invocable:\n  true'],
    ['only the other value on a line', 'user-invocable:\n  true\nother:\n  user-invocable: false'],
  ])('writes the text anew with %s', (_name, lines) => {
    expect(write(head + lines)).toBe('success');
  });

  it('splits the text as often for many settings as for one', () => {
    const splits = (count: number) => {
      const flags = Array.from({ length: count }, (_, index) => `flag-${index}: true`);
      const split = jest.spyOn(String.prototype, 'split');
      try {
        expect(write(head + flags.join('\n'))).toBe('kept');
        return split.mock.calls.filter(([separator]) => String(separator) === '\n').length;
      } finally {
        split.mockRestore();
      }
    };
    expect(splits(50)).toBe(splits(1));
  });
});
