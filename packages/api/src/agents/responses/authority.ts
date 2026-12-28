import { PermissionBits, Permissions, PermissionTypes } from 'librechat-data-provider';
import { getTenantId, SYSTEM_TENANT_ID, tenantStorage } from '@librechat/data-schemas';
import type {
  AppConfig,
  IUser,
  IRole,
  ResponseOwner,
  AgentApiKeyBinding,
} from '@librechat/data-schemas';
import { isTwoFactorEnrollmentRequired } from '~/auth/twoFactor';
import { responseTenantId, isResponseTenantId } from './scope';

/** Whether a key that was made for one piece of work may still run an agent for its owner. */
export type AuthorizeBinding = (
  binding: AgentApiKeyBinding,
  keyId: string,
  owner: ResponseOwner,
  agentId: string,
) => Promise<boolean>;

export interface BackgroundResponseAuthorityDependencies {
  enrollmentRequired?: typeof isTwoFactorEnrollmentRequired;
  findUser: (userId: string) => Promise<IUser | null>;
  getKey: (
    keyId: string,
    userId: string,
  ) => Promise<{ expiresAt?: Date; binding?: AgentApiKeyBinding } | null>;
  authorizeBinding?: AuthorizeBinding;
  getRole: (role: string) => Promise<IRole | null>;
  getConfig: (user: IUser) => Promise<AppConfig>;
  getAgentPermissions: (
    agentId: string,
    user: { id: string; role: string; idOnTheSource?: string | null },
  ) => Promise<number>;
  isPrincipalActive: (userId: string) => Promise<boolean>;
  now?: () => number;
}

export function createBackgroundResponseAuthority(deps: BackgroundResponseAuthorityDependencies) {
  const resolve = createBackgroundResponseAuthorityResolver(deps);
  return async (...args: Parameters<typeof resolve>): Promise<boolean> =>
    Boolean(await resolve(...args));
}

/** Background work retains its original credential's authority, not the worker's signing key. */
export function createBackgroundResponseAuthorityResolver(
  deps: BackgroundResponseAuthorityDependencies,
) {
  const resolve = createKeyAuthority(deps);
  return async (...args: Parameters<typeof resolve>): Promise<AppConfig | false> => {
    const found = await resolve(...args);
    return found.ok && found.config.endpoints?.agents?.remoteApi?.background?.enabled === true
      ? found.config
      : false;
  };
}

/** Whether a key still holds: `key` when it is gone or expired, `access` when it may not run this. */
export type KeyAuthority =
  | { ok: true; config: AppConfig }
  | { ok: false; reason: 'key' | 'access' };

const NO_ACCESS: KeyAuthority = { ok: false, reason: 'access' };

/** What work sent with an API key is checked for when it starts, in its owner's own tenant. */
export function createKeyAuthority(deps: BackgroundResponseAuthorityDependencies) {
  return async (
    owner: ResponseOwner,
    agentId: string,
    sourceKeyId?: string,
    loadedUser?: IUser,
  ): Promise<KeyAuthority> => {
    if (!sourceKeyId || !isResponseTenantId(owner.tenantId)) return NO_ACCESS;
    const tenantId = responseTenantId(owner.tenantId);
    const currentTenant = getTenantId();
    if (
      currentTenant != null &&
      currentTenant !== SYSTEM_TENANT_ID &&
      responseTenantId(currentTenant) !== tenantId
    )
      return NO_ACCESS;
    return tenantStorage.run({ tenantId, userId: owner.userId }, async () => {
      const user = loadedUser ?? (await deps.findUser(owner.userId));
      if (
        !user ||
        String(user._id) !== owner.userId ||
        !isResponseTenantId(user.tenantId) ||
        responseTenantId(user.tenantId) !== tenantId ||
        !user.role ||
        (deps.enrollmentRequired ?? isTwoFactorEnrollmentRequired)(user)
      )
        return NO_ACCESS;
      const [key, role, config, active, permissions] = await Promise.all([
        deps.getKey(sourceKeyId, owner.userId),
        deps.getRole(user.role),
        deps.getConfig(user),
        deps.isPrincipalActive(owner.userId),
        deps.getAgentPermissions(agentId, {
          id: owner.userId,
          role: user.role,
          idOnTheSource: user.idOnTheSource,
        }),
      ]);
      if (!key || (key.expiresAt && key.expiresAt.getTime() <= (deps.now ?? Date.now)()))
        return { ok: false, reason: 'key' };
      if (
        key.binding &&
        !(await deps.authorizeBinding?.(
          key.binding,
          sourceKeyId,
          { userId: owner.userId, tenantId },
          agentId,
        ))
      )
        return NO_ACCESS;
      return active &&
        role?.permissions?.[PermissionTypes.REMOTE_AGENTS]?.[Permissions.USE] === true &&
        config.endpoints?.agents?.remoteApi?.auth?.apiKey?.enabled !== false &&
        (permissions & PermissionBits.VIEW) === PermissionBits.VIEW
        ? { ok: true, config }
        : NO_ACCESS;
    });
  };
}
