import { PrincipalType } from 'librechat-data-provider';
import type { SkillUseCheck } from './access';
import { createSkillUseCheck } from './access';

/** A host that permits the skills in the fixture. */
export const allowSkillUse: SkillUseCheck = ({ req }) => ({
  user: async () => ({ id: req?.user?.id ?? 'user', idOnTheSource: null, skillStates: {} }),
  accept: async () => true,
});

/** Unit fixtures supply the stored user and grants. The catalog suite uses MongoDB. */
export const learningUse = createSkillUseCheck({
  getUserById: async () => ({ role: 'USER' }),
  getRoleByName: async () => ({ permissions: { SKILLS: { USE: true } } }),
  getUserPrincipals: async ({ userId }) => [
    { principalType: PrincipalType.USER, principalId: userId },
  ],
  hasPermission: async () => true,
});
