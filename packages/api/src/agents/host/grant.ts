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
  /** Reads a role, and creates a default one that is not stored yet. */
  getRoleByName: AllMethods['getRoleByName'];
}

/**
 * Makes what the web process sends with a run: keys derived for what the run seals itself, and
 * the stored credentials of the settings that apply to its user, opened. The merged settings are
 * the ones the request has loaded already, from the same cache. For a run that asks again they are
 * read anew.
 *
 * The user's role is read here too, because a tenant's default role is stored when it is first asked
 * for, and the process that executes the run may only read roles.
 */
export function createRunGrantReader({
  getKey,
  getAppConfig,
  findUser,
  getRoleByName,
}: RunGrantDependencies): (owner: RunOwner, isRepeated?: boolean) => Promise<RunStart> {
  return async ({ userId, tenantId, user }, isRepeated) => {
    const key = getKey();
    if (!key) throw new Error('A run needs CREDS_KEY in the process that hands it over');
    /** A queued response arrives with its token alone, before any tenant was set for it. */
    const within = <T>(read: () => Promise<T>): Promise<T> =>
      user ? read() : tenantStorage.run({ tenantId, userId }, read);
    const owner =
      user ?? (await within(async () => withSourceIdentity(await findUser({ _id: userId }))));
    const role = isRepeated ? undefined : owner?.role;
    const [config] = await Promise.all([
      getAppConfig({
        ...getAppConfigOptionsFromUser(owner && { ...owner, id: userId }, tenantId),
        skipRuntimeAugmentation: true,
        bypassOverrideCache: isRepeated,
        sealed: true,
      }),
      role && within(() => getRoleByName(role)),
    ]);
    const balance = getBalanceConfig(config);
    return {
      keys: deriveRunKeys(key, tenantId),
      settings: openRunSettings(config),
      ...(balance?.enabled ? { balance } : {}),
    };
  };
}
