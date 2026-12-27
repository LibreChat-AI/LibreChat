import type { SkillUseCheck } from './access';

/** A host that permits the skills in the fixture. */
export const allowSkillUse: SkillUseCheck = ({ req }) => ({
  user: async () => ({ id: req?.user?.id ?? 'user', idOnTheSource: null, skillStates: {} }),
  accept: async () => true,
});
