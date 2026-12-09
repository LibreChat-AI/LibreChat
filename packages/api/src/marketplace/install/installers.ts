import type { LinkedInstructionsCache } from '~/agents/instructions/linked';
import type { PromptInstallDeps } from './prompt';
import type { InstallerRegistry } from './types';
import { createInstallerRegistry } from './types';
import { createPromptCacheHooks } from './hooks';
import { createPromptInstaller } from './prompt';

export interface MarketplaceInstallersDeps {
  /** The database methods the installers read and write through. */
  db: Omit<PromptInstallDeps, 'grantPermission' | 'onPromoted' | 'onRemoved'>;
  grantPermission: PromptInstallDeps['grantPermission'];
  caches: { linkedInstructions: LinkedInstructionsCache };
}

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
export function createMarketplaceInstallers(deps: MarketplaceInstallersDeps): {
  installers: InstallerRegistry;
} {
  const { db, grantPermission, caches } = deps;
  const installers = createInstallerRegistry([
    createPromptInstaller({
      ...db,
      grantPermission,
      ...createPromptCacheHooks(caches.linkedInstructions),
    }),
  ]);
  return { installers };
}
