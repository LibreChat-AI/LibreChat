import {
  Permissions,
  PermissionTypes,
  PermissionBits,
  isSlackAppVerified,
  isSlackAppUnanswered,
  channelConfigSchema,
  channelActorMatchesChannel,
} from 'librechat-data-provider';
import type {
  IUser,
  IRole,
  AgentChannelMethods,
  AgentChannelRecord,
  ChannelIdentityStorage,
  ChannelRunStorage,
  SlackHomeStorage,
} from '@librechat/data-schemas';
import type {
  ChannelExternalIdentity,
  ChannelRunAdmission,
  ChannelRunPrincipal,
  ChannelConfig,
} from 'librechat-data-provider';
import type { ChannelIdentityDependencies, ChannelResolveOptions } from './identity';
import type { SlackProfileReader } from './slackProfile';
import { isTwoFactorEnrollmentRequired } from '~/auth/twoFactor';
import { createChannelIdentityService } from './identity';
import { isSameEmail } from '~/auth/email';
import { allowsEvent } from './threadText';

export interface ChannelAuthorityDependencies {
  channels: Pick<AgentChannelMethods, 'getAgentChannelMetadata'>;
  getConfig: (user: IUser) => Promise<Pick<ChannelConfig, 'enabled'>>;
  enrollmentRequired?: typeof isTwoFactorEnrollmentRequired;
  identityStorage: ChannelIdentityStorage;
  /** Optional run storage enabling server-side first-prompt auto-replay on link confirmation. */
  runStorage?: Pick<ChannelRunStorage, 'admit'>;
  /** Throws when the linked user must sign in before a run may act for them, as at admission. */
  requireSignIn?: (
    channel: AgentChannelRecord,
    externalUserId: string,
    userId: string,
  ) => Promise<void>;
  readSlackProfile?: SlackProfileReader;
  requireSlackLinkEmailMatch?: () => Promise<boolean>;
  findUser: (userId: string) => Promise<IUser | null>;
  getRole: (role: string) => Promise<IRole | null>;
  isPrincipalActive: (userId: string) => Promise<boolean>;
  getAgentPermissions: (agentId: string, user: { id: string; role: string }) => Promise<number>;
  /** Optional workspace lookup storage enabling workspace-wide App Home and agent switching. */
  homeStorage?: Pick<SlackHomeStorage, 'listWorkspaceActiveChannels'>;
  /** Installed by the composition that supplies the link page. */
  publicBaseUrl?: string;
  getLifetimes?: ChannelIdentityDependencies['getLifetimes'];
  reply?: ChannelIdentityDependencies['reply'];
}

export function channelExternalIdentity(
  channel: AgentChannelRecord,
  externalUserId: string,
): ChannelExternalIdentity {
  if (channel.type !== 'slack') throw new TypeError('Unsupported channel identity provider');
  return {
    tenantId: channel.tenantId || '_',
    channelId: channel.channelId,
    channelRevision: channel.revision,
    teamId: channel.slack?.teamId ?? '',
    appId: channel.slack?.appId ?? '',
    externalUserId,
    agentId: channel.agentId,
  };
}

/** Resolved workspace actor for App Home, agent switching, and downstream Part 3 workspace linking. */
export interface ResolvedWorkspaceActor {
  userId: string;
  role: string;
  accountLabel?: string;
  linkedChannelIds: Set<string>;
  channels: AgentChannelRecord[];
}

/** A Slack actor is never mapped from thread history or from an activator's exported API key. */
export interface ChannelAuthority {
  identity: ReturnType<typeof createChannelIdentityService>;
  resolvePrincipal(
    channel: AgentChannelRecord,
    actor: ChannelRunAdmission['actor'],
    options?: ChannelResolveOptions,
  ): Promise<ChannelRunPrincipal | null>;
  /**
   * Resolves a Slack user's live-eligible LibreChat identity across a shared workspace.
   * Part 3 seam: once workspace-scoped links ship, swap the identity scan here while keeping
   * all callers (App Home, agent switching, message shortcuts) unchanged.
   */
  resolveWorkspaceActor(input: {
    tenantId: string;
    workspaceId: string;
    teamId: string;
    externalUserId: string;
    now?: number;
  }): Promise<ResolvedWorkspaceActor | null>;
  canViewAgent(actor: { userId: string; role: string }, agentId: string): Promise<boolean>;
}

export function createChannelAuthority(deps: ChannelAuthorityDependencies): ChannelAuthority {
  const defaults = channelConfigSchema.parse({});
  const hasUsableApp = (channel: Parameters<typeof isSlackAppVerified>[0], unanswered: boolean) =>
    isSlackAppVerified(channel) || (unanswered && isSlackAppUnanswered(channel));
  async function isTrustedLinkOrigin(
    actor: ChannelExternalIdentity,
    verified = false,
    unanswered = false,
  ): Promise<boolean> {
    const channel = await deps.channels.getAgentChannelMetadata(actor.channelId);
    if (!channel) return verified;
    return (
      channel.type === 'slack' &&
      hasUsableApp(channel, unanswered) &&
      (channel.tenantId || '_') === actor.tenantId &&
      channel.slack?.teamId === actor.teamId &&
      channel.slack?.appId === actor.appId
    );
  }
  async function current(identity: ChannelExternalIdentity, unanswered = false) {
    if (identity.provider !== undefined) return null;
    const channel = await deps.channels.getAgentChannelMetadata(identity.channelId);
    return channel &&
      channel.type === 'slack' &&
      channel.status === 'active' &&
      hasUsableApp(channel, unanswered) &&
      (channel.tenantId || '_') === identity.tenantId &&
      channel.agentId === identity.agentId &&
      channel.slack?.teamId === identity.teamId &&
      (!identity.appId || channel.slack?.appId === identity.appId) &&
      channel.revision === identity.channelRevision
      ? channel
      : null;
  }
  async function loadEligibleUser(tenantId: string, userId: string): Promise<IUser | null> {
    const user = await deps.findUser(userId);
    if (
      !user ||
      String(user._id) !== userId ||
      (user.tenantId || '_') !== tenantId ||
      !user.role ||
      (deps.enrollmentRequired ?? isTwoFactorEnrollmentRequired)(user)
    )
      return null;
    return user;
  }

  function isEligible(
    role: Awaited<ReturnType<typeof deps.getRole>>,
    config: Awaited<ReturnType<typeof deps.getConfig>>,
    active: boolean,
  ): boolean {
    return (
      active &&
      config.enabled &&
      role?.permissions?.[PermissionTypes.REMOTE_AGENTS]?.[Permissions.USE] === true &&
      role?.permissions?.[PermissionTypes.AGENTS]?.[Permissions.USE] === true
    );
  }

  async function resolveEligibleUser(
    tenantId: string,
    userId: string,
  ): Promise<{ user: IUser; role: string } | null> {
    const user = await loadEligibleUser(tenantId, userId);
    if (!user?.role) return null;
    const [role, config, active] = await Promise.all([
      deps.getRole(user.role),
      deps.getConfig(user),
      deps.isPrincipalActive(userId),
    ]);
    return isEligible(role, config, active) ? { user, role: user.role } : null;
  }

  async function canViewAgent(
    actor: { userId: string; role: string },
    agentId: string,
  ): Promise<boolean> {
    const permissions = await deps.getAgentPermissions(agentId, {
      id: actor.userId,
      role: actor.role,
    });
    return (permissions & PermissionBits.VIEW) === PermissionBits.VIEW;
  }

  const identity = createChannelIdentityService({
    storage: deps.identityStorage,
    reply: deps.reply,
    channelIsCurrent: async (actor, unanswered) => Boolean(await current(actor, unanswered)),
    isTrustedLinkOrigin,
    canUse: async (actor, userId, unanswered) => {
      const channel = await current(actor, unanswered);
      if (!channel || (channel.credentialMode === 'shared' && channel.createdBy !== userId))
        return false;
      const user = await loadEligibleUser(actor.tenantId, userId);
      if (!user?.role) return false;
      const [role, config, active, permissions] = await Promise.all([
        deps.getRole(user.role),
        deps.getConfig(user),
        deps.isPrincipalActive(userId),
        deps.getAgentPermissions(channel.agentId, { id: userId, role: user.role }),
      ]);
      return (
        isEligible(role, config, active) &&
        (permissions & PermissionBits.VIEW) === PermissionBits.VIEW
      );
    },
    verifyLinkAccount: async (actor, userId) => {
      if (!(await deps.requireSlackLinkEmailMatch?.())) return true;
      const user = await loadEligibleUser(actor.tenantId, userId);
      if (!user?.emailVerified || !user.email) return false;
      const profile = await deps.readSlackProfile?.(
        { channelId: actor.channelId, revision: actor.channelRevision },
        actor.externalUserId,
      );
      return isSameEmail(profile?.email, user.email);
    },
    isWorkspaceUserEligible: async (tenantId, userId) =>
      Boolean(await resolveEligibleUser(tenantId, userId)),
    // First-prompt auto-replay requires explicit in-Slack confirmation ("Confirm & run request")
    // and intentionally ships with fixed constants rather than a new librechat.yaml switch.
    replayPendingPrompt: deps.runStorage
      ? async (prompt, linkedPrincipal) => {
          const channel = await deps.channels.getAgentChannelMetadata(prompt.channelId);
          if (
            !channel ||
            channel.type !== 'slack' ||
            channel.status !== 'active' ||
            channel.revision !== prompt.channelRevision ||
            channel.agentId !== prompt.agentId ||
            !channelActorMatchesChannel(channel, prompt.actor) ||
            !allowsEvent(channel, prompt.eventId)
          ) {
            return false;
          }
          const principal = await resolvePrincipal(channel, prompt.actor);
          if (
            !principal ||
            principal.userId !== linkedPrincipal.userId ||
            principal.linkId !== linkedPrincipal.linkId ||
            principal.linkRevision !== linkedPrincipal.linkRevision ||
            principal.channelRevision !== prompt.channelRevision
          ) {
            return false;
          }
          /** A throw leaves the link confirmed and the question unasked, so nobody hears it runs. */
          await deps.requireSignIn?.(channel, prompt.actor.externalUserId, principal.userId);
          await deps.runStorage!.admit(
            {
              tenantId: channel.tenantId ?? '_',
              channelId: channel.channelId,
              agentId: channel.agentId,
              workspaceId: channel.workspaceId,
              principal,
              admission: {
                eventId: prompt.eventId,
                externalChannelId: prompt.externalChannelId,
                externalThreadKey: prompt.externalThreadKey,
                externalMessageKey: prompt.externalMessageKey,
                actor: prompt.actor,
                input: prompt.input,
              },
            },
            Date.now(),
          );
          return true;
        }
      : undefined,
    publicBaseUrl: deps.publicBaseUrl,
    ticketLifetimeMs: defaults.ticketLifetimeMs,
    linkLifetimeMs: defaults.linkLifetimeMs,
    getLifetimes: deps.getLifetimes,
  });
  async function resolvePrincipal(
    channel: AgentChannelRecord,
    actor: ChannelRunAdmission['actor'],
    options?: ChannelResolveOptions,
  ): Promise<ChannelRunPrincipal | null> {
    if (channel.type !== 'slack' || !channelActorMatchesChannel(channel, actor)) return null;
    const linked = await identity.resolve(
      channelExternalIdentity(channel, actor.externalUserId),
      undefined,
      options,
    );
    if (!linked.ok) return null;
    return {
      userId: linked.value.userId,
      channelRevision: channel.revision,
      linkId: linked.value.linkId,
      linkRevision: linked.value.revision,
    };
  }
  async function resolveWorkspaceActor(input: {
    tenantId: string;
    workspaceId: string;
    teamId: string;
    externalUserId: string;
    now?: number;
  }): Promise<ResolvedWorkspaceActor | null> {
    if (!deps.homeStorage) return null;
    const currentTime = input.now ?? Date.now();
    const [channels, appId] = await Promise.all([
      deps.homeStorage.listWorkspaceActiveChannels(input.tenantId, input.workspaceId),
      deps.identityStorage.readSlackWorkspaceAppId(input.tenantId, input.workspaceId, input.teamId),
    ]);
    if (!channels.length || !appId) return null;
    const lookup = await deps.identityStorage.readWorkspaceIdentity(
      input.tenantId,
      input.teamId,
      appId,
      input.externalUserId,
      currentTime,
    );
    if (
      lookup.kind === 'none' ||
      lookup.kind === 'conflict' ||
      (lookup.kind === 'workspace' && lookup.hasLegacyConflict)
    )
      return null;
    const record = lookup.record;
    if (!record.userId || record.state !== 'active' || record.expiresAtMs <= currentTime)
      return null;
    if (
      record.scope === 'workspace' &&
      !(await isTrustedLinkOrigin(
        { ...record.identity, channelId: record.originChannelId ?? record.identity.channelId },
        record.originAppVerified,
      ))
    )
      return null;
    const eligible = await resolveEligibleUser(input.tenantId, record.userId);
    if (!eligible) return null;
    await identity.slideExpiry(record, currentTime);
    return {
      userId: record.userId,
      role: eligible.role,
      accountLabel: record.accountLabel ?? eligible.user.name ?? eligible.user.email ?? undefined,
      linkedChannelIds: new Set(channels.map((channel) => channel.channelId)),
      channels,
    };
  }
  return { identity, resolvePrincipal, resolveWorkspaceActor, canViewAgent };
}
