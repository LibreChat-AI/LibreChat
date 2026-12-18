import {
  Permissions,
  PermissionTypes,
  PermissionBits,
  channelConfigSchema,
  channelActorMatchesChannel,
} from 'librechat-data-provider';
import type {
  IUser,
  IRole,
  AgentChannelMethods,
  AgentChannelRecord,
  ChannelIdentityStorage,
  SlackHomeStorage,
} from '@librechat/data-schemas';
import type {
  ChannelExternalIdentity,
  ChannelRunAdmission,
  ChannelRunPrincipal,
  ChannelConfig,
} from 'librechat-data-provider';
import type { ChannelIdentityDependencies } from './identity';
import { isTwoFactorEnrollmentRequired } from '~/auth/twoFactor';
import { createChannelIdentityService } from './identity';

export interface ChannelAuthorityDependencies {
  channels: Pick<AgentChannelMethods, 'getAgentChannelMetadata'>;
  getConfig: (user: IUser) => Promise<Pick<ChannelConfig, 'enabled'>>;
  enrollmentRequired?: typeof isTwoFactorEnrollmentRequired;
  identityStorage: ChannelIdentityStorage;
  findUser: (userId: string) => Promise<IUser | null>;
  getRole: (role: string) => Promise<IRole | null>;
  isPrincipalActive: (userId: string) => Promise<boolean>;
  getAgentPermissions: (agentId: string, user: { id: string; role: string }) => Promise<number>;
  /** Optional workspace lookup storage enabling workspace-wide App Home and agent switching. */
  homeStorage?: Pick<SlackHomeStorage, 'listWorkspaceActiveChannels' | 'listActorActiveIdentities'>;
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
  async function current(identity: ChannelExternalIdentity) {
    if (identity.provider !== undefined) return null;
    const channel = await deps.channels.getAgentChannelMetadata(identity.channelId);
    return channel &&
      channel.type === 'slack' &&
      channel.status === 'active' &&
      (channel.tenantId || '_') === identity.tenantId &&
      channel.agentId === identity.agentId &&
      channel.slack?.teamId === identity.teamId &&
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
    channelIsCurrent: async (actor) => Boolean(await current(actor)),
    canUse: async (actor, userId) => {
      const channel = await current(actor);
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
    publicBaseUrl: deps.publicBaseUrl,
    ticketLifetimeMs: defaults.ticketLifetimeMs,
    linkLifetimeMs: defaults.linkLifetimeMs,
    getLifetimes: deps.getLifetimes,
  });
  async function resolvePrincipal(
    channel: AgentChannelRecord,
    actor: ChannelRunAdmission['actor'],
  ): Promise<ChannelRunPrincipal | null> {
    if (channel.type !== 'slack' || !channelActorMatchesChannel(channel, actor)) return null;
    const linked = await identity.resolve(channelExternalIdentity(channel, actor.externalUserId));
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
    const now = input.now ?? Date.now();
    const [channels, identities] = await Promise.all([
      deps.homeStorage.listWorkspaceActiveChannels(input.tenantId, input.workspaceId),
      deps.homeStorage.listActorActiveIdentities(
        input.tenantId,
        input.teamId,
        input.externalUserId,
        now,
      ),
    ]);
    if (!channels.length || !identities.length) return null;
    const byChannel = new Map(channels.map((channel) => [channel.channelId, channel]));
    const userIds = new Set<string>();
    const linkedChannelIds = new Set<string>();
    let accountLabel: string | undefined;
    for (const row of identities) {
      if (!row.userId || row.state !== 'active' || row.expiresAtMs <= now) continue;
      const channel = byChannel.get(row.identity.channelId);
      if (
        !channel ||
        channel.revision !== row.identity.channelRevision ||
        channel.agentId !== row.identity.agentId ||
        channel.slack?.teamId !== input.teamId
      )
        continue;
      userIds.add(row.userId);
      linkedChannelIds.add(channel.channelId);
      if (!accountLabel && row.accountLabel) accountLabel = row.accountLabel;
    }
    // Fail closed if no active workspace link exists or conflicting users are linked.
    if (userIds.size !== 1) return null;
    const [userId] = userIds;
    const eligible = await resolveEligibleUser(input.tenantId, userId);
    if (!eligible) return null;
    return {
      userId,
      role: eligible.role,
      accountLabel: accountLabel ?? eligible.user.name ?? eligible.user.email ?? undefined,
      linkedChannelIds,
      channels,
    };
  }
  return { identity, resolvePrincipal, resolveWorkspaceActor, canViewAgent };
}
