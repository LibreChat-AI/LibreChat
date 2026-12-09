import type { LinkedInstructionsCache } from '~/agents/instructions/linked';
import type { SkillFileRemoverDeps, SkillInstallDeps } from './skill';
import type { AuthUserDocCacheStore } from '~/auth/userDocCache';
import type { ListingMCP, ListingMCPDeps } from '../mcp';
import type { MCPServerInstallDeps } from './mcpServer';
import type { PromptInstallDeps } from './prompt';
import type { InstallerRegistry } from './types';
import { createSkillInstaller, createSkillFileRemover, createSkillCacheHooks } from './skill';
import { createMCPServerInstaller } from './mcpServer';
import { createInstallerRegistry } from './types';
import { createPromptCacheHooks } from './hooks';
import { createPromptInstaller } from './prompt';
import { createListingMCP } from '../mcp';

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
    Pick<SkillFileRemoverDeps, 'deleteSkillFile'> &
    ListingMCPDeps['db'] &
    Pick<ListingMCPDeps, 'deleteAclEntries' | 'revokePermission'>;
  grantPermission: PromptInstallDeps['grantPermission'];
  checkPermission: MCPServerInstallDeps['checkPermission'];
  findAccessibleResources: MCPServerInstallDeps['findAccessibleResources'];
  deleteSkill: SkillInstallDeps['deleteSkill'];
  saveSkillFile: SkillInstallDeps['saveSkillFile'];
  /** The deployment's own skills, which a user's skill-state pruning must never drop. */
  getDeploymentSkillIds: SkillInstallDeps['getDeploymentSkillIds'];
  getStrategyFunctions: SkillFileRemoverDeps['getStrategyFunctions'];
  /** The MCP runtime the marketplace-owned servers are materialized on. */
  mcp: Omit<ListingMCPDeps, 'db' | 'grantPermission' | 'deleteAclEntries' | 'revokePermission'>;
  caches: { linkedInstructions: LinkedInstructionsCache; authUserDoc: AuthUserDocCacheStore };
}

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
export function createMarketplaceInstallers(deps: MarketplaceInstallersDeps): {
  installers: InstallerRegistry;
  listingMCP: ListingMCP;
} {
  const {
    db,
    grantPermission,
    checkPermission,
    findAccessibleResources,
    getDeploymentSkillIds,
    caches,
  } = deps;
  /** The marketplace-owned MCP servers: materialized on approval, removed by a takedown. */
  const listingMCP = createListingMCP({
    db,
    grantPermission,
    deleteAclEntries: db.deleteAclEntries,
    revokePermission: db.revokePermission,
    ...deps.mcp,
  });
  const installers = createInstallerRegistry([
    createPromptInstaller({
      ...db,
      grantPermission,
      ...createPromptCacheHooks(caches.linkedInstructions),
    }),
    createSkillInstaller({
      ...db,
      grantPermission,
      deleteSkill: deps.deleteSkill,
      saveSkillFile: deps.saveSkillFile,
      getDeploymentSkillIds,
      removeSkillFile: createSkillFileRemover({
        getStrategyFunctions: deps.getStrategyFunctions,
        ...db,
      }),
      ...createSkillCacheHooks(caches.authUserDoc),
    }),
    createMCPServerInstaller({ listingMCP, checkPermission, findAccessibleResources }),
  ]);
  return { installers, listingMCP };
}
