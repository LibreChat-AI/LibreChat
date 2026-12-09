import type { LinkedInstructionsCache } from '~/agents/instructions/linked';
import type { SkillFileRemoverDeps, SkillInstallDeps } from './skill';
import type { AuthUserDocCacheStore } from '~/auth/userDocCache';
import type { PromptInstallDeps } from './prompt';
import type { InstallerRegistry } from './types';
import { createSkillInstaller, createSkillFileRemover, createSkillCacheHooks } from './skill';
import { createInstallerRegistry } from './types';
import { createPromptCacheHooks } from './hooks';
import { createPromptInstaller } from './prompt';

type Granted = 'grantPermission' | 'onPromoted' | 'onRemoved';
type SkillWired =
  | 'grantPermission'
  | 'removeSkillFile'
  | 'invalidateUserDoc'
  | 'deleteSkill'
  | 'saveSkillFile'
  | 'getDeploymentSkillIds';

export interface MarketplaceInstallersDeps {
  /** The database methods the installers read and write through. */
  db: Omit<PromptInstallDeps, Granted> &
    Omit<SkillInstallDeps, SkillWired> &
    Pick<SkillFileRemoverDeps, 'deleteSkillFile'>;
  grantPermission: PromptInstallDeps['grantPermission'];
  deleteSkill: SkillInstallDeps['deleteSkill'];
  saveSkillFile: SkillInstallDeps['saveSkillFile'];
  /** The deployment's own skills, which a user's skill-state pruning must never drop. */
  getDeploymentSkillIds: SkillInstallDeps['getDeploymentSkillIds'];
  getStrategyFunctions: SkillFileRemoverDeps['getStrategyFunctions'];
  caches: { linkedInstructions: LinkedInstructionsCache; authUserDoc: AuthUserDocCacheStore };
}

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
export function createMarketplaceInstallers(deps: MarketplaceInstallersDeps): {
  installers: InstallerRegistry;
} {
  const {
    db,
    grantPermission,
    deleteSkill,
    saveSkillFile,
    getDeploymentSkillIds,
    getStrategyFunctions,
    caches,
  } = deps;
  const installers = createInstallerRegistry([
    createPromptInstaller({
      ...db,
      grantPermission,
      ...createPromptCacheHooks(caches.linkedInstructions),
    }),
    createSkillInstaller({
      ...db,
      grantPermission,
      deleteSkill,
      saveSkillFile,
      getDeploymentSkillIds,
      removeSkillFile: createSkillFileRemover({ getStrategyFunctions, ...db }),
      ...createSkillCacheHooks(caches.authUserDoc),
    }),
  ]);
  return { installers };
}
