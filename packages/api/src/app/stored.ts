import type { AppConfig } from '@librechat/data-schemas';
import { markRefusedCodeEnvironments } from '~/code/address';
import { reportStoredAddresses } from '~/endpoints/address';

/** Checks the addresses stored documents add to a merged config, before it is served. */
export async function checkStoredAddresses(appConfig: AppConfig): Promise<AppConfig> {
  reportStoredAddresses(appConfig);
  return await markRefusedCodeEnvironments(appConfig);
}
