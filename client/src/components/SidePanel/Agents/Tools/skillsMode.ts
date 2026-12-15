import { useCallback, useEffect } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { SkillsScope, resolveAgentSkillsScope } from 'librechat-data-provider';
import type { AgentForm } from '~/common';

/**
 * The agent's skills mode and authoring flag, read and written as one setting.
 *
 * Legacy agents persist no explicit scope; the shared resolver maps their enabled +
 * allowlist shape onto one of the three modes. Two shapes are reconciled with what is
 * displayed, without dirtying the form, since the user did not ask for them:
 *
 * 1. `skills_enabled` with no explicit scope, where the meaning depends on whether the
 *    allowlist is empty. The resolved scope is pinned so the next save persists it.
 * 2. Either capability flag left on under a resolved Off, which `skills_enabled: true`
 *    with `skills_scope: none` produces through the API. `skillDeps` exposes the
 *    skill-authoring tools for either flag, so that shape runs with skills reported as
 *    disabled. Off means no skills at all.
 */
export function useSkillsMode() {
  const { setValue, control } = useFormContext<AgentForm>();
  const skillsValue = useWatch({ control, name: 'skills' });
  const skillsEnabledValue = useWatch({ control, name: 'skills_enabled' });
  const skillsScopeValue = useWatch({ control, name: 'skills_scope' });
  const authoring = useWatch({ control, name: 'skill_authoring_enabled' }) === true;
  const mode = resolveAgentSkillsScope(skillsValue, skillsEnabledValue, skillsScopeValue);

  useEffect(() => {
    if (skillsEnabledValue === true && skillsScopeValue === undefined) {
      setValue('skills_scope', mode, { shouldDirty: false });
    }
    if (mode !== SkillsScope.none) {
      return;
    }
    if (skillsEnabledValue === true) {
      setValue('skills_enabled', false, { shouldDirty: false });
    }
    if (authoring) {
      setValue('skill_authoring_enabled', false, { shouldDirty: false });
    }
  }, [mode, skillsEnabledValue, skillsScopeValue, authoring, setValue]);

  /** The mode is the single source of truth for catalog exposure, so each choice writes
   *  it outright. `skills` is left alone: `all` and `off` ignore the allowlist at
   *  runtime, which is what lets a return to `selected` restore the previous picks. */
  const setMode = useCallback(
    (next: string) => {
      const scope = next as SkillsScope;
      /** Compared against the resolved mode, not the persisted scope: a disabled agent
       *  that kept `skills_scope: all` renders as Off, and matching on the raw field
       *  would swallow the click that re-enables it. */
      if (scope === mode) {
        return;
      }
      setValue('skills_enabled', scope !== SkillsScope.none, { shouldDirty: true });
      setValue('skills_scope', scope, { shouldDirty: true });
      /** Authoring is a separate capability, but `off` must mean no skills at all:
       *  leaving it set would still inject the skill-authoring tools. */
      if (scope === SkillsScope.none) {
        setValue('skill_authoring_enabled', false, { shouldDirty: true });
      }
    },
    [mode, setValue],
  );

  const setAuthoring = useCallback(
    (on: boolean) => setValue('skill_authoring_enabled', on, { shouldDirty: true }),
    [setValue],
  );

  return { mode, setMode, authoring, setAuthoring };
}
