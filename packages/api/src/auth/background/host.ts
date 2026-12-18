import { tenantStorage } from '@librechat/data-schemas';
import { backgroundSignInSchema, Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AgentApiKeyBinding, AppConfig, IRole, IUser } from '@librechat/data-schemas';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type {
  BackgroundSignInDependencies,
  BackgroundSignInPrincipal,
  BackgroundSignInRevocation,
  BackgroundSignInSettings,
  BackgroundSignInSource,
} from './service';
import type { GetAppConfigOptions } from '~/app/service';
import type { BackgroundSignInHttp } from './http';
import { createBackgroundSignInHttp, toBackgroundSignInPrincipal } from './http';
import { BackgroundSignInRequiredError } from './errors';
import { createBackgroundSignIn } from './service';

const DAY_MS = 24 * 60 * 60 * 1000;
const PRINCIPAL_FIELDS = '_id provider tenantId openidId openidIssuer role';
/** Any of these lets a user start runs that act without them. */
const RUN_PERMISSIONS = [
  PermissionTypes.REMOTE_AGENTS,
  PermissionTypes.SCHEDULES,
  PermissionTypes.AGENT_EVENTS,
] as const;

export interface BackgroundSignInHostDependencies {
  methods: BackgroundSignInDependencies['store'] & {
    getUserById(userId: string, fields: string): Promise<IUser | null>;
    isAgentTriggerPrincipalActive(userId: string): Promise<boolean>;
    getRoleByName(role: string): Promise<IRole | null>;
    getAgentApiKeyById(
      keyId: string,
      userId: string,
    ): Promise<{ binding?: AgentApiKeyBinding } | null>;
  };
  flights: BackgroundSignInDependencies['flights'];
  provider: BackgroundSignInDependencies['provider'];
  getAppConfig(options: GetAppConfigOptions): Promise<AppConfig>;
  redirectUri: string;
  clientUrl: string;
}

export interface BackgroundSignInHost extends BackgroundSignInHttp {
  /** Throws {@link BackgroundSignInRequiredError} when this run needs a sign-in and has none. */
  require(run: BackgroundSignInRun, userId: string): Promise<void>;
  /** Whether the user must sign in first. Throws when that cannot be told right now. */
  isBlocked(run: BackgroundSignInRun, userId: string): Promise<boolean>;
  /** The tokens a schedule or event would run with, for the check made before it starts. */
  getUpstreamTokens(user: IUser): Promise<BackgroundSignInSource | null>;
  /** Removes the sign-in of a user who may no longer start any of these runs. */
  recheck(userId: string): Promise<void>;
  revoke(user: IUser, reason: BackgroundSignInRevocation): Promise<void>;
  revokeById(userId: string, reason: BackgroundSignInRevocation): Promise<void>;
}

/** Background sign-in for one deployment: its settings, its users and its routes. */
export function createBackgroundSignInHost({
  methods,
  flights,
  provider,
  getAppConfig,
  redirectUri,
  clientUrl,
}: BackgroundSignInHostDependencies): BackgroundSignInHost {
  /** The operator's file only: an override must never turn on a credential store. */
  async function getSettings(): Promise<BackgroundSignInSettings> {
    const { backgroundSignIn } = await getAppConfig({ baseOnly: true });
    const { enabled, maxAgeDays, idleDays, runs } = backgroundSignInSchema.parse(
      backgroundSignIn ?? {},
    );
    return { enabled, runs, maxAgeMs: maxAgeDays * DAY_MS, idleMs: idleDays * DAY_MS };
  }

  async function getPrincipal(userId: string): Promise<BackgroundSignInPrincipal | null> {
    const [user, active] = await Promise.all([
      methods.getUserById(userId, PRINCIPAL_FIELDS),
      methods.isAgentTriggerPrincipalActive(userId),
    ]);
    return user && active ? toBackgroundSignInPrincipal(user) : null;
  }

  const signIn = createBackgroundSignIn({
    flights,
    provider,
    getSettings,
    getPrincipal,
    store: methods,
    isPermitted: async ({ role: name }) => {
      const role = name ? await methods.getRoleByName(name) : null;
      return RUN_PERMISSIONS.some((type) => role?.permissions?.[type]?.[Permissions.USE] === true);
    },
  });

  async function require(run: BackgroundSignInRun, userId: string): Promise<void> {
    const { enabled, runs } = await getSettings();
    if (!enabled || !runs.includes(run)) return;
    const user = await getPrincipal(userId);
    if (!user) throw new BackgroundSignInRequiredError('missing');
    await signIn.provide(run, user);
  }

  return {
    ...createBackgroundSignInHttp({
      signIn,
      clientUrl,
      redirectUri,
      isBoundKey: async (keyId, userId) =>
        (await methods.getAgentApiKeyById(keyId, userId))?.binding != null,
    }),
    require,
    getUpstreamTokens: (user) => signIn.source('automations', toBackgroundSignInPrincipal(user)),
    async isBlocked(run, userId) {
      try {
        await require(run, userId);
        return false;
      } catch (error) {
        if (error instanceof BackgroundSignInRequiredError) return true;
        throw error;
      }
    },
    async recheck(userId) {
      const user = await getPrincipal(userId);
      if (user?.provider === 'openid') await signIn.status(user);
    },
    revoke: async (user, reason) => {
      if (user.provider !== 'openid') return;
      await signIn.revoke(toBackgroundSignInPrincipal(user), reason);
    },
    async revokeById(userId, reason) {
      const user = await methods.getUserById(userId, PRINCIPAL_FIELDS);
      if (user?.provider !== 'openid') return;
      const work = () => signIn.revoke(toBackgroundSignInPrincipal(user), reason);
      await (user.tenantId ? tenantStorage.run({ tenantId: user.tenantId, userId }, work) : work());
    },
  };
}
