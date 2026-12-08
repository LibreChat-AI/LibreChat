import { SystemRoles } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';

/**
 * Whether this viewer should ask the server for Insights at all: administrators read it by
 * default unless `interface.insights` is false, and everyone else once `ENABLE_INSIGHTS` is on.
 * The server decides what each of them may read.
 */
export function insightsAvailable(config: TStartupConfig | undefined, role?: string): boolean {
  if (config?.insightsEnabled === true) {
    return true;
  }
  return role === SystemRoles.ADMIN && config?.interface?.insights !== false;
}
