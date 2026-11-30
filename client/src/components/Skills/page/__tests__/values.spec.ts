import { InvocationMode } from 'librechat-data-provider';
import type { TSkill } from 'librechat-data-provider';
import { skillHref } from '~/components/Skills/utils/links';
import { modeOf, toPayload, toValues } from '../values';

const skill = {
  _id: 'abc',
  name: 'a',
  description: 'd',
  body: 'b',
  frontmatter: { name: 'a', description: 'd', extra: 'keep' },
} as unknown as TSkill;

describe('invocation mode', () => {
  it('reads the stored flags as one choice', () => {
    expect(modeOf({})).toBe(InvocationMode.both);
    expect(modeOf({ disableModelInvocation: true })).toBe(InvocationMode.manual);
    expect(modeOf({ userInvocable: false })).toBe(InvocationMode.auto);
  });

  it('sends nothing about the mode or flags when they did not change', () => {
    const payload = toPayload(toValues(skill), skill);
    expect(payload).not.toHaveProperty('frontmatter');
    expect(payload).not.toHaveProperty('alwaysApply');
  });

  it('writes the mode through frontmatter, keeping the other keys', () => {
    const payload = toPayload({ ...toValues(skill), mode: InvocationMode.manual }, skill);
    expect(payload.frontmatter).toEqual({
      extra: 'keep',
      'user-invocable': true,
      'disable-model-invocation': true,
    });
  });
});

describe('skillHref', () => {
  it('opens inside the workspace section on a page and in the editor dialog otherwise', () => {
    expect(skillHref(true, 'a b')).toBe('/workspace/skills?skill=a%20b');
    expect(skillHref(true, 'x', 'r/f.md')).toBe('/workspace/skills?skill=x&file=r%2Ff.md');
    expect(skillHref(false, 'x', 'r/f.md')).toBe('?skill=x&file=r%2Ff.md');
  });
});
