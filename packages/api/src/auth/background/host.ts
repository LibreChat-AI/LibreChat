import { logger, tenantStorage } from '@librechat/data-schemas';
import { backgroundSignInSchema, Permissions, PermissionTypes } from 'librechat-data-provider';
import type {
  AgentApiKeyBinding,
  AgentChannelRecord,
  ChannelRunRecord,
  AppConfig,
  IRole,
  IUser,
} from '@librechat/data-schemas';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type {
  BackgroundSignInDependencies,
  BackgroundSignInPrincipal,
  BackgroundSignInRevocation,
  BackgroundSignInSettings,
  BackgroundSignInSource,
  BackgroundSignInTokens,
} from './service';
import type { EligibleRun, BackgroundSignInHttp, BackgroundSignInHttpDependencies } from './http';
import type { SlackProfileReader } from '~/channels/slackProfile';
import type { GetAppConfigOptions } from '~/app/service';
import { createBackgroundSignInHttp, toBackgroundSignInPrincipal } from './http';
import { BackgroundSignInRequiredError } from './errors';
import { createBackgroundSignIn } from './service';
import { getSafeErrorMetadata } from '~/utils';
import { isSameEmail } from '~/auth/email';

const DAY_MS = 24 * 60 * 60 * 1000;
const PRINCIPAL_FIELDS = '_id provider tenantId openidId openidIssuer role';
/** Any of these lets a user start runs that act without them. */
const RUN_PERMISSIONS = [
  PermissionTypes.REMOTE_AGENTS,
  PermissionTypes.SCHEDULES,
  PermissionTypes.AGENT_EVENTS,
] as const;

/** What the client is told: it asks for the sign-in's state only where an operator offers one. */
export function resolveBackgroundSignInOffer(config?: Partial<AppConfig>): true | undefined {
  return config?.backgroundSignIn?.enabled === true ? true : undefined;
}

/** A channel as far as this needs to know it. */
type Channel = Pick<AgentChannelRecord, 'channelId' | 'tenantId' | 'revision' | 'credentialMode'>;

export interface BackgroundSignInHostDependencies {
  methods: BackgroundSignInDependencies['store'] & {
    getUserById(userId: string, fields: string): Promise<IUser | null>;
    isAgentTriggerPrincipalActive(userId: string): Promise<boolean>;
    getRoleByName(role: string): Promise<IRole | null>;
    getAgentApiKeyById(
      keyId: string,
      userId: string,
    ): Promise<{ binding?: AgentApiKeyBinding } | null>;
    getAgentChannelMetadata(channelId: string): Promise<Channel | null>;
  };
  /** Read only where the operator asks for matching emails. */
  readChannelRun(
    tenantId: string,
    channelId: string,
    runId: string,
  ): Promise<Pick<ChannelRunRecord, 'admission' | 'principal'> | null>;
  readSlackProfile: SlackProfileReader;
  flights: BackgroundSignInDependencies['flights'];
  provider: BackgroundSignInDependencies['provider'];
  flowSecret: BackgroundSignInDependencies['flowSecret'];
  getAppConfig(options: GetAppConfigOptions): Promise<AppConfig>;
  getLogin: BackgroundSignInHttpDependencies['getLogin'];
  clientUrl: string;
  /** Asks the process that signs people in, where this one only executes runs. */
  remote?: BackgroundSignInHttpDependencies['remote'];
}

/** What a run was started by, where its user was not there to start it. */
type UnattendedSignIn =
  | { kind: 'apiKey' }
  | { kind: 'key'; keyId: string }
  | { kind: 'automations' }
  | { kind: 'channels' };

export interface BackgroundSignInHost extends BackgroundSignInHttp {
  /** Throws {@link BackgroundSignInRequiredError} when this run needs a sign-in and has none. */
  require(run: BackgroundSignInRun, userId: string): Promise<void>;
  /** The same for a channel message. A run that would not carry the sign-in does not need it. */
  requireInChannel(channel: Channel, externalUserId: string, userId: string): Promise<void>;
  /** Whether the user must sign in first. Throws when that cannot be told right now. */
  isBlocked(run: BackgroundSignInRun, userId: string, needed?: boolean): Promise<boolean>;
  /** The tokens of a run that executes in another process, or null when it carries none. */
  issue(
    signIn: UnattendedSignIn,
    user: IUser,
    options: { issued?: string; renew?: boolean },
  ): Promise<BackgroundSignInTokens | null>;
  /** The tokens a schedule or event would run with, for the check made before it starts. */
  getUpstreamTokens(user: IUser): Promise<BackgroundSignInSource | null>;
  /** Removes the sign-in of a user who may no longer start any of these runs. */
  recheck(userId: string): Promise<void>;
  revoke(user: IUser, reason: BackgroundSignInRevocation): Promise<void>;
  revokeById(userId: string, reason: BackgroundSignInRevocation): Promise<void>;
  /**
   * Signs the user out: ends the browser session, then removes the stored sign-in, also when the
   * session did not end cleanly. The retry a browser sends then may no longer name the user, so
   * `endSession` must also clear the browser's cookies: the removal can still fail after it.
   */
  signOut<T>(user: IUser | undefined, endSession: () => Promise<T>): Promise<T>;
}

/** Background sign-in for one deployment: its settings, its users and its routes. */
export function createBackgroundSignInHost({
  methods,
  readChannelRun,
  readSlackProfile,
  flights,
  provider,
  flowSecret,
  getAppConfig,
  getLogin,
  clientUrl,
  remote,
}: BackgroundSignInHostDependencies): BackgroundSignInHost {
  /** The operator's file only: an override must never turn on a credential store. */
  async function getSettings(): Promise<BackgroundSignInSettings & { requireEmailMatch: boolean }> {
    const { backgroundSignIn } = await getAppConfig({ baseOnly: true });
    const { maxAgeDays, idleDays, ...settings } = backgroundSignInSchema.parse(
      backgroundSignIn ?? {},
    );
    return { ...settings, maxAgeMs: maxAgeDays * DAY_MS, idleMs: idleDays * DAY_MS };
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
    flowSecret,
    getSettings,
    getPrincipal,
    store: methods,
    isPermitted: async ({ role: name }) => {
      const role = name ? await methods.getRoleByName(name) : null;
      return RUN_PERMISSIONS.some((type) => role?.permissions?.[type]?.[Permissions.USE] === true);
    },
  });

  /** `needed`: something is known to ask for the token, so a missing sign-in counts either way. */
  async function require(run: BackgroundSignInRun, userId: string, needed = false): Promise<void> {
    const { enabled, runs, require: when } = await getSettings();
    if (!enabled || !runs.includes(run) || (when === 'whenNeeded' && !needed)) return;
    const user = await getPrincipal(userId);
    if (!user) throw new BackgroundSignInRequiredError('missing');
    await signIn.provide(run, user, null);
  }

  /**
   * In a shared channel another person's message can run as the owner, so only channels where
   * every member acts as themselves count. Whoever asks for a link can also have somebody else
   * accept it, so an operator can ask for the same email on both sides. That is compared when a
   * run needs the sign-in, never stored on the link: both addresses can change after linking.
   */
  async function isEligible(
    channel: Channel | null,
    readActor: (channel: Channel) => Promise<string | undefined> | string,
    userId: string,
  ): Promise<boolean> {
    if (channel?.credentialMode !== 'per_user') return false;
    if (!(await getSettings()).requireEmailMatch) return true;
    const { channelId } = channel;
    const externalUserId = await readActor(channel);
    if (!externalUserId) return false;
    const [{ email, missing }, user] = await Promise.all([
      readSlackProfile(channel, externalUserId),
      methods.getUserById(userId, 'email'),
    ]);
    if (isSameEmail(email, user?.email)) return true;
    logger.warn('[backgroundSignIn] Channel run goes without the stored sign-in', {
      userId,
      channelId,
      externalUserId,
      reason: email ? 'email_mismatch' : missing,
    });
    return false;
  }

  /**
   * Also while this is off, or a sign-in its user ended would work again once it is back on. But
   * then nobody can be asked to try again for a feature they do not have, so a failure is logged.
   */
  async function remove(work: () => Promise<void>): Promise<void> {
    if ((await getSettings()).enabled) return work();
    await work().catch((error) =>
      logger.warn('[backgroundSignIn] Not removed while off', getSafeErrorMetadata(error)),
    );
  }

  /** Only Discord messages come this way, and Discord tells the app no confirmed email. */
  const runOfChannelMessage = async (): Promise<EligibleRun | null> =>
    (await getSettings()).requireEmailMatch ? null : { run: 'channels' };

  /** Looked up again for each question, because what a key or a channel allows can change. */
  async function runOf(signIn: UnattendedSignIn, userId: string): Promise<EligibleRun | null> {
    if (signIn.kind === 'key') return runOfKey(signIn.keyId, userId);
    if (signIn.kind === 'channels') return runOfChannelMessage();
    return { run: signIn.kind === 'apiKey' ? 'apiKeys' : signIn.kind };
  }

  const revoke: BackgroundSignInHost['revoke'] = async (user, reason) => {
    if (user.provider !== 'openid') return;
    await remove(() => signIn.revoke(toBackgroundSignInPrincipal(user), reason));
  };

  const runOfKey: BackgroundSignInHttpDependencies['runOfKey'] = async (keyId, userId) => {
    const key = await methods.getAgentApiKeyById(keyId, userId);
    /** A key that is gone by now starts nothing. One that ends later stops nothing. */
    if (!key) return null;
    if (!key.binding) return { run: 'apiKeys' };
    if (key.binding.kind !== 'channel_run') return null;
    const [channelId, runId] = key.binding.id.split('/');
    const actorOf = async ({ tenantId }: Channel) => {
      const run = await readChannelRun(tenantId || '_', channelId, runId);
      return run?.principal.userId === userId ? run.admission.actor.externalUserId : undefined;
    };
    const check = async () =>
      isEligible(await methods.getAgentChannelMetadata(channelId), actorOf, userId);
    return (await check()) ? { run: 'channels', isEligible: check } : null;
  };

  return {
    ...createBackgroundSignInHttp({
      signIn,
      remote,
      runOfKey,
      clientUrl,
      getLogin,
      runOfChannelMessage,
    }),
    require,
    async requireInChannel(channel, externalUserId, userId) {
      const { enabled, runs } = await getSettings();
      if (!enabled || !runs.includes('channels')) return;
      if (await isEligible(channel, () => externalUserId, userId))
        await require('channels', userId);
    },
    async issue(from, user, { issued, renew }) {
      const principal = toBackgroundSignInPrincipal(user);
      if (!(await signIn.isEnabled())) return null;
      const eligible = await runOf(from, principal.id);
      if (!eligible) {
        if (issued) throw new BackgroundSignInRequiredError('not_eligible');
        return null;
      }
      /** A run asks again while it works; the audit log names it once. */
      const use = issued ? null : 'used';
      const source = await signIn.source(eligible.run, principal, use, issued);
      return source ? source({ forceRefresh: renew }) : null;
    },
    getUpstreamTokens: (user) =>
      signIn.source('automations', toBackgroundSignInPrincipal(user), 'checked'),
    async isBlocked(run, userId, needed) {
      try {
        await require(run, userId, needed);
        return false;
      } catch (error) {
        if (error instanceof BackgroundSignInRequiredError) return true;
        throw error;
      }
    },
    async recheck(userId) {
      if (!(await getSettings()).enabled) return;
      const user = await getPrincipal(userId);
      if (user) await signIn.recheck(user);
    },
    revoke,
    revokeById: (userId, reason) =>
      remove(async () => {
        const user = await methods.getUserById(userId, PRINCIPAL_FIELDS);
        if (user?.provider !== 'openid') return;
        const work = () => signIn.revoke(toBackgroundSignInPrincipal(user), reason);
        await (user.tenantId
          ? tenantStorage.run({ tenantId: user.tenantId, userId }, work)
          : work());
      }),
    async signOut(user, endSession) {
      const end = async () => {
        if (user) await revoke(user, 'signed_out');
      };
      let result: Awaited<ReturnType<typeof endSession>>;
      try {
        result = await endSession();
      } catch (error) {
        await end().catch(() => undefined);
        throw error;
      }
      await end();
      return result;
    },
  };
}
