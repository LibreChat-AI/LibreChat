import { InvocationMode } from 'librechat-data-provider';
import type { TSkill, TCreateSkill, TUpdateSkillPayload } from 'librechat-data-provider';

export interface SkillValues {
  name: string;
  description: string;
  body: string;
  category: string;
  mode: InvocationMode;
  alwaysApply: boolean;
}

export const DEFAULT_BODY = `# Overview

Describe what this skill does and how it should be applied.

## When to use

- List concrete signals that should trigger this skill
- Add examples that make the trigger unambiguous

## How to apply

Walk through the steps the agent should take.
`;

export const EMPTY_VALUES: SkillValues = {
  name: '',
  description: '',
  body: DEFAULT_BODY,
  category: '',
  mode: InvocationMode.both,
  alwaysApply: false,
};

/** How the stored flags read as one choice. A skill nobody restricted can be started by
 *  the agent and by the user, which is what `both` means. */
export function modeOf(skill: Pick<TSkill, 'disableModelInvocation' | 'userInvocable'>) {
  if (skill.disableModelInvocation === true) {
    return InvocationMode.manual;
  }
  if (skill.userInvocable === false) {
    return InvocationMode.auto;
  }
  return InvocationMode.both;
}

export function toValues(skill: TSkill): SkillValues {
  return {
    name: skill.name,
    description: skill.description,
    body: skill.body ?? '',
    category: skill.category ?? '',
    mode: modeOf(skill),
    alwaysApply: skill.alwaysApply === true,
  };
}

/** The frontmatter keys that carry a mode. The server derives the stored flags from them. */
function modeFrontmatter(mode: InvocationMode) {
  return {
    'user-invocable': mode !== InvocationMode.auto,
    'disable-model-invocation': mode === InvocationMode.manual,
  };
}

/** What the form sends. Only what changed rides along on an update, so an edit to the name
 *  never rewrites a mode or flag the author did not touch. */
export function toPayload(values: SkillValues): TCreateSkill;
export function toPayload(values: SkillValues, skill: TSkill): TUpdateSkillPayload;
export function toPayload(values: SkillValues, skill?: TSkill): TCreateSkill | TUpdateSkillPayload {
  const base = skill ? toValues(skill) : EMPTY_VALUES;
  const sendsBody = skill == null || values.body !== base.body;
  const payload: TUpdateSkillPayload = {
    name: values.name.trim(),
    description: values.description.trim(),
    ...(sendsBody ? { body: values.body } : {}),
    /* An emptied category is sent as '' so the stored one is cleared, not left in place. */
    category:
      skill && values.category !== base.category ? values.category : values.category || undefined,
  };
  if (values.mode !== base.mode) {
    const { name: _name, description: _description, ...rest } = skill?.frontmatter ?? {};
    payload.frontmatter = { ...rest, ...modeFrontmatter(values.mode) };
  }
  /* The server reads a submitted body or frontmatter for its own always-apply key and lets
     it decide the flag, so the switch's value rides along with either to keep it as shown. */
  if (sendsBody || payload.frontmatter != null || values.alwaysApply !== base.alwaysApply) {
    payload.alwaysApply = values.alwaysApply;
  }
  return skill == null ? ({ ...payload, body: values.body } as TCreateSkill) : payload;
}
