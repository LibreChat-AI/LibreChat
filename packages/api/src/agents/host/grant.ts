import { tenantStorage } from '@librechat/data-schemas';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { GetAppConfigOptions } from '~/app/service';
import type { RunOwner, RunStart } from './ingress';
import { getAppConfigOptionsFromUser, withSourceIdentity } from '~/app/service';
import { openRunSettings } from '~/admin/secrets';
import { getBalanceConfig } from '~/app/config';
import { deriveRunKeys } from './keys';

export interface RunGrantDependencies {
  /** The deployment's credential key. */
  getKey: () => string | undefined;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  findUser: AllMethods['findUser'];
}

/**
 * Makes what the web process sends with a run: keys derived for what the run seals itself, and
 * the stored credentials of the settings that apply to its user, opened. The merged settings are
 * the ones the request has loaded already, from the same cache. For a run that asks again they are
 * read anew.
 */
export function createRunGrantReader({
  getKey,
  getAppConfig,
  findUser,
}: RunGrantDependencies): (owner: RunOwner, isRepeated?: boolean) => Promise<RunStart> {
  return async ({ userId, tenantId, user }, isRepeated) => {
    const key = getKey();
    if (!key) throw new Error('A run needs CREDS_KEY in the process that hands it over');
    /** A queued response arrives with its token alone, before any tenant was set for it. */
    const owner =
      user ??
      (await tenantStorage.run({ tenantId, userId }, async () =>
        withSourceIdentity(await findUser({ _id: userId })),
      ));
    const config = await getAppConfig({
      ...getAppConfigOptionsFromUser(owner && { ...owner, id: userId }, tenantId),
      skipRuntimeAugmentation: true,
      bypassOverrideCache: isRepeated,
      sealed: true,
    });
    const balance = getBalanceConfig(config);
    return {
      keys: deriveRunKeys(key, tenantId),
      settings: openRunSettings(config),
      ...(balance?.enabled ? { balance } : {}),
    };
  };
}
