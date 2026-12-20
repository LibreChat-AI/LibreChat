import { InvocationMode } from 'librechat-data-provider';
import type { TSkill } from 'librechat-data-provider';
import { promptHref } from '~/components/Prompts/utils/links';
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

  it('sends nothing about the mode, the flags or the body when they did not change', () => {
    const payload = toPayload(toValues(skill), skill);
    expect(payload).not.toHaveProperty('frontmatter');
    expect(payload).not.toHaveProperty('alwaysApply');
    expect(payload).not.toHaveProperty('body');
  });

  it('keeps always-apply on when a later save carries the body', () => {
    const stored = { ...skill, alwaysApply: true } as TSkill;
    const payload = toPayload({ ...toValues(stored), body: 'b2' }, stored);
    expect(payload).toMatchObject({ body: 'b2', alwaysApply: true });
  });

  it('clears a stored category that was emptied', () => {
    const stored = { ...skill, category: 'writing' } as TSkill;
    const payload = toPayload({ ...toValues(stored), category: '' }, stored);
    expect(payload).toHaveProperty('category', '');
  });

  it('keeps always-apply as shown when only the invocation mode changes', () => {
    const stored = {
      ...skill,
      alwaysApply: false,
      frontmatter: { ...skill.frontmatter, 'always-apply': true },
    } as unknown as TSkill;
    const payload = toPayload({ ...toValues(stored), mode: InvocationMode.manual }, stored);
    expect(payload).toMatchObject({ alwaysApply: false });
    expect(payload).not.toHaveProperty('body');
  });

  it('creates with the body and the switch as set', () => {
    const payload = toPayload({ ...toValues(skill), alwaysApply: true });
    expect(payload).toMatchObject({ body: 'b', alwaysApply: true });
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

  it('keeps the chat route search beside the sidebar, replacing only the editor params', () => {
    expect(skillHref(false, 'x', null, '?projectId=p1&skill=old&file=a.md')).toBe(
      '?projectId=p1&skill=x',
    );
    expect(promptHref(false, 'g1', '?projectId=p1&skill=old')).toBe('?projectId=p1&promptId=g1');
    expect(promptHref(true, 'g1', '?projectId=p1')).toBe('/workspace/prompts?prompt=g1');
  });
});
