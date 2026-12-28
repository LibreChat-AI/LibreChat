import { createHash, randomBytes } from 'node:crypto';
import {
  isSlackConversationId,
  isSlackReplyURL,
  sanitizeSlackActorHandle,
  SLACK_LINK_SLIDE_INTERVAL_MS,
  SLACK_REPLY_LIFETIME_MS,
  sameChannelExternalIdentity,
  workspaceIdentityChannelId,
} from 'librechat-data-provider';
import type {
  ChannelExternalIdentity,
  ChannelLink,
  ChannelLinkView,
  ChannelLinkTicket,
  ChannelIdentityResult,
} from 'librechat-data-provider';
import type {
  ChannelIdentityPendingPrompt,
  ChannelIdentityRecord,
  ChannelIdentityStorage,
} from '@librechat/data-schemas';

export interface ChannelLinkPrincipal {
  userId: string;
  tenantId: string;
  accountLabel: string;
}

export interface ChannelLinkIssueOptions {
  actorHandle?: string;
  originExternalChannelId?: string;
  pendingPrompt?: Omit<
    ChannelIdentityPendingPrompt,
    'attempt' | 'expiresAtMs' | 'replayedAtMs' | 'replayedRunId'
  >;
}

export interface ChannelLinkConfirmResult extends ChannelLink {
  replayed?: boolean;
  replayedAttachments?: boolean;
}

export interface ChannelResolveOptions {
  /** Extends the link, for something its person just did in Slack. */
  slide?: boolean;
  /** Also accepts a channel whose app Slack has not named yet. Only to decide whether a refused run
   * may wait for that answer, never to let one act. */
  unanswered?: boolean;
}

export interface ChannelIdentityDependencies {
  storage: ChannelIdentityStorage;
  /** Must check current active channel, supported mode, agent, team and exact revision. */
  channelIsCurrent: (identity: ChannelExternalIdentity, unanswered?: boolean) => Promise<boolean>;
  /**
   * Whether the channel that issued a workspace link is one whose app Slack vouches for. The channel
   * itself decides; `verified`, kept on the link, only counts once that channel is deleted.
   */
  isTrustedLinkOrigin?: (
    identity: ChannelExternalIdentity,
    verified?: boolean,
    unanswered?: boolean,
  ) => Promise<boolean>;
  /** Current principal existence, tenant membership, agent USE permission and deployment eligibility.
   * Shared owner-only mode additionally requires userId === channel.createdBy. */
  canUse: (
    identity: ChannelExternalIdentity,
    userId: string,
    unanswered?: boolean,
  ) => Promise<boolean>;
  /** Proves that the Slack actor and the LibreChat account own the same verified address. */
  verifyLinkAccount: (identity: ChannelExternalIdentity, userId: string) => Promise<boolean>;
  /** Workspace-level eligibility check (tenant, active user, role, 2FA, config) without a single channel. */
  isWorkspaceUserEligible?: (tenantId: string, userId: string) => Promise<boolean>;
  /** Whether the Slack team and app still have at least one active channel for this user. */
  isTeamAvailable?: (
    tenantId: string,
    teamId: string,
    appId: string,
    userId: string,
  ) => Promise<boolean>;
  /** Server-side replay callback executed once on link activation after live authority verification. */
  replayPendingPrompt?: (
    prompt: ChannelIdentityPendingPrompt,
    principal: { userId: string; linkId: string; linkRevision: string },
  ) => Promise<boolean>;
  /** Absence disables new browser tickets without affecting existing identity authority. */
  publicBaseUrl?: string;
  ticketLifetimeMs: number;
  linkLifetimeMs: number;
  getLifetimes?: () => Promise<{ ticketLifetimeMs: number; linkLifetimeMs: number }>;
  now?: () => number;
  reply?: {
    encrypt: (url: string) => Promise<string>;
    decrypt: (value: string) => Promise<string>;
    update: (url: string, view: ChannelLinkView) => Promise<void>;
    onError: () => void;
  };
}

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const nonce = (): string => randomBytes(32).toString('base64url');
const failure = <T>(
  code: Extract<ChannelIdentityResult<T>, { ok: false }>['error']['code'],
): ChannelIdentityResult<T> => ({ ok: false, error: { code } });

export function sameChannelActor(a: ChannelExternalIdentity, b: ChannelExternalIdentity): boolean {
  return sameChannelExternalIdentity(a, b);
}

function matchesActor(record: ChannelIdentityRecord, actor: ChannelExternalIdentity): boolean {
  if (record.identity.provider !== undefined || actor.provider !== undefined) return false;
  if (record.scope === 'workspace') {
    return (
      Boolean(record.identity.appId) &&
      record.identity.appId === actor.appId &&
      record.tenantId === actor.tenantId &&
      record.identity.tenantId === actor.tenantId &&
      record.identity.teamId === actor.teamId &&
      record.identity.channelId === workspaceIdentityChannelId(actor.teamId, actor.appId!) &&
      record.identity.externalUserId === actor.externalUserId
    );
  }
  return sameChannelActor(record.identity, actor);
}

function originIdentity(record: ChannelIdentityRecord): ChannelExternalIdentity {
  if (record.scope === 'workspace' && record.originChannelId) {
    return { ...record.identity, channelId: record.originChannelId };
  }
  return record.identity;
}

function view(
  record: ChannelIdentityRecord,
  currentTime: number,
  extra?: { workspaceName?: string; replayed?: boolean; replayedAttachments?: boolean },
): ChannelLinkView {
  const expiry = record.state === 'active' ? record.expiresAtMs : record.ticketExpiresAtMs;
  const hasPendingPrompt = Boolean(
    record.pendingPromptMeta &&
      record.pendingPromptMeta.attempt === record.ticketHash &&
      record.pendingPromptMeta.expiresAtMs > currentTime &&
      ['pending', 'accepted'].includes(record.state),
  );
  const storedReplayed = Boolean(
    record.state === 'active' &&
      record.ticketHash &&
      record.replayOutcome?.attempt === record.ticketHash,
  );
  const replayed = extra?.replayed === true || storedReplayed;
  const replayedAttachments =
    extra?.replayedAttachments === true ||
    Boolean(storedReplayed && record.replayOutcome?.attachments === true);
  return {
    identity: record.identity,
    linkId: record.linkId,
    revision: record.revision,
    ...(record.scope ? { scope: record.scope } : {}),
    state: record.state !== 'revoked' && expiry <= currentTime ? 'expired' : record.state,
    expiresAtMs: expiry,
    ...(record.lastUsedAtMs != null ? { lastUsedAtMs: record.lastUsedAtMs } : {}),
    ...(record.accountLabel ? { accountLabel: record.accountLabel } : {}),
    ...(record.actorHandle ? { actorHandle: record.actorHandle } : {}),
    ...(extra?.workspaceName ? { workspaceName: extra.workspaceName } : {}),
    ...(record.originExternalChannelId
      ? { originExternalChannelId: record.originExternalChannelId }
      : {}),
    ...(hasPendingPrompt ? { hasPendingPrompt: true } : {}),
    ...(replayed ? { replayed: true } : {}),
    ...(replayedAttachments ? { replayedAttachments: true } : {}),
  };
}

/** A link is identity consent, never an OAuth refresh credential or a transferable API key. */
export function createChannelIdentityService(deps: ChannelIdentityDependencies) {
  const now = deps.now ?? Date.now;
  if (
    ![deps.ticketLifetimeMs, deps.linkLifetimeMs].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  ) {
    throw new Error('Channel link lifetimes must be positive safe integers');
  }
  async function permittedForIdentity(
    actor: ChannelExternalIdentity,
    userId: string,
    unanswered?: boolean,
  ): Promise<boolean> {
    const [current, allowed] = await Promise.all([
      deps.channelIsCurrent(actor, unanswered),
      deps.canUse(actor, userId, unanswered),
    ]);
    return current && allowed;
  }
  async function permitted(record: ChannelIdentityRecord, userId: string): Promise<boolean> {
    return permittedForIdentity(originIdentity(record), userId);
  }
  async function hasTrustedOrigin(
    record: ChannelIdentityRecord,
    unanswered?: boolean,
  ): Promise<boolean> {
    return (
      deps.isTrustedLinkOrigin == null ||
      (await deps.isTrustedLinkOrigin(originIdentity(record), record.originAppVerified, unanswered))
    );
  }
  async function workspaceAvailable(
    record: ChannelIdentityRecord,
    userId: string,
  ): Promise<boolean> {
    if (record.scope !== 'workspace') return permitted(record, userId);
    const appId = record.identity.appId;
    if (!appId) return false;
    const [eligible, teamActive, trustedOrigin] = await Promise.all([
      deps.isWorkspaceUserEligible
        ? deps.isWorkspaceUserEligible(record.tenantId, userId)
        : permitted(record, userId),
      deps.isTeamAvailable
        ? deps.isTeamAvailable(record.tenantId, record.identity.teamId, appId, userId)
        : deps.storage.hasActiveSlackTeamChannel(
            record.tenantId,
            record.identity.teamId,
            appId,
            userId,
          ),
      hasTrustedOrigin(record),
    ]);
    return eligible && teamActive && trustedOrigin;
  }
  async function currentView(
    record: ChannelIdentityRecord,
    extra?: { workspaceName?: string },
  ): Promise<ChannelLinkView> {
    const projected = view(record, now(), extra);
    if (projected.state === 'active') {
      if (!record.userId || !(await workspaceAvailable(record, record.userId)))
        return { ...projected, state: 'unavailable' };
      return projected;
    }
    if (
      projected.state === 'accepted' &&
      (!record.userId || !(await permitted(record, record.userId)))
    )
      return { ...projected, state: 'unavailable' };
    return projected;
  }
  async function lifetime(kind: 'ticketLifetimeMs' | 'linkLifetimeMs'): Promise<number> {
    const value = (await deps.getLifetimes?.())?.[kind] ?? deps[kind];
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error('Channel link lifetime is invalid');
    return value;
  }
  async function slideExpiry(
    record: ChannelIdentityRecord,
    currentTime: number,
  ): Promise<{ expiresAtMs: number; lastUsedAtMs?: number }> {
    if (record.state !== 'active' || !record.userId || record.expiresAtMs <= currentTime) {
      return { expiresAtMs: record.expiresAtMs, lastUsedAtMs: record.lastUsedAtMs };
    }
    const linkLifetime = await lifetime('linkLifetimeMs');
    const nextExpiresAtMs = currentTime + linkLifetime;
    const threshold = Math.max(
      1,
      Math.min(SLACK_LINK_SLIDE_INTERVAL_MS, Math.floor(linkLifetime / 4)),
    );
    if (nextExpiresAtMs - record.expiresAtMs < threshold) {
      return { expiresAtMs: record.expiresAtMs, lastUsedAtMs: record.lastUsedAtMs };
    }
    const touched = await deps.storage.touchChannelIdentityExpiry({
      tenantId: record.tenantId,
      linkId: record.linkId,
      revision: record.revision,
      userId: record.userId,
      now: currentTime,
      nextExpiresAtMs,
    });
    return touched
      ? { expiresAtMs: nextExpiresAtMs, lastUsedAtMs: currentTime }
      : { expiresAtMs: record.expiresAtMs, lastUsedAtMs: record.lastUsedAtMs };
  }
  async function ticket(
    principal: ChannelLinkPrincipal,
    secret: string,
  ): Promise<ChannelIdentityRecord | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) return null;
    return deps.storage.readChannelTicket(principal.tenantId, hash(secret));
  }
  async function updateReply(
    record: Pick<
      ChannelIdentityRecord,
      'tenantId' | 'linkId' | 'ticketHash' | 'identity' | 'scope' | 'originChannelId'
    >,
  ): Promise<void> {
    if (!deps.reply || record.identity.provider !== undefined) return;
    try {
      const current = await deps.storage.readChannelLink(record.tenantId, record.linkId);
      const reply = current?.slackReply;
      if (
        !current ||
        !reply ||
        reply.attempt !== record.ticketHash ||
        !sameChannelActor(current.identity, record.identity)
      )
        return;
      if (reply.expiresAtMs <= now() || !(await deps.channelIsCurrent(originIdentity(current)))) {
        await deps.storage.clearChannelIdentityReply(
          current.tenantId,
          current.linkId,
          reply.attempt,
        );
        return;
      }
      if (
        current.state !== 'accepted' ||
        reply.claimed ||
        !current.userId ||
        !(await permitted(current, current.userId))
      )
        return;
      const url = await deps.reply.decrypt(reply.encryptedUrl);
      if (!isSlackReplyURL(url)) throw new TypeError('Invalid Slack reply');
      // Consume before the write, including ambiguous failures. Retrying an old accepted
      // write could restore its button after terminal success. Fresh mentions recover.
      if (!(await deps.storage.claimChannelIdentityReply(current, reply))) return;
      await deps.reply.update(url, view(current, now()));
      const latest = await deps.storage.readChannelLink(current.tenantId, current.linkId);
      // Reconcile the exact attempt after a paused write, including invalidation.
      // Never display a replacement attempt's account on this older private card.
      if (reply.expiresAtMs <= now()) return;
      const projected =
        latest?.ticketHash === current.ticketHash &&
        sameChannelActor(latest.identity, current.identity)
          ? await currentView(latest)
          : null;
      if (projected?.state === 'accepted') return;
      await deps.reply.update(
        url,
        projected?.state === 'active'
          ? projected
          : {
              ...view(current, now()),
              state: 'unavailable',
              accountLabel: undefined,
              actorHandle: undefined,
            },
      );
    } catch {
      // Consent has committed; a cosmetic Slack failure must not turn it into a failed mutation.
      deps.reply.onError();
    }
  }
  return {
    async slideExpiry(
      record: ChannelIdentityRecord,
      currentTime: number,
    ): Promise<{ expiresAtMs: number; lastUsedAtMs?: number }> {
      return slideExpiry(record, currentTime);
    },
    /** Best-effort handle refresh from trusted Slack ingress without changing revision. */
    async refreshHandle(
      identity: ChannelExternalIdentity,
      rawHandle: string | undefined,
    ): Promise<void> {
      const handle = sanitizeSlackActorHandle(rawHandle);
      if (!handle || !identity.appId) return;
      const lookup = await deps.storage.readWorkspaceIdentity(
        identity.tenantId,
        identity.teamId,
        identity.appId,
        identity.externalUserId,
        now(),
        identity.channelId,
      );
      if (lookup.kind !== 'workspace' && lookup.kind !== 'legacy') return;
      if (lookup.record.actorHandle === handle) return;
      await deps.storage.updateChannelIdentityHandle({
        tenantId: lookup.record.tenantId,
        linkId: lookup.record.linkId,
        revision: lookup.record.revision,
        actorHandle: handle,
      });
    },
    /** Best-effort notification after a Slack callback has been acknowledged. */
    async notifyReply(
      identity: ChannelExternalIdentity,
      linkId: string,
      attempt: string,
    ): Promise<void> {
      const record = await deps.storage.readChannelLink(identity.tenantId, linkId);
      if (!record || record.ticketHash !== attempt || !matchesActor(record, identity)) return;
      if (
        originIdentity(record).channelId !== identity.channelId &&
        !(await deps.channelIsCurrent(identity))
      )
        return;
      await updateReply(record);
    },
    async registerReply(
      identity: ChannelExternalIdentity,
      linkId: string,
      attempt: string,
      url: string,
      actorHandle?: string,
    ): Promise<ChannelIdentityResult<null>> {
      if (
        identity.provider !== undefined ||
        !deps.reply ||
        !isSlackReplyURL(url) ||
        !/^[a-f0-9]{64}$/.test(attempt)
      )
        return failure('forbidden');
      const record = await deps.storage.readChannelLink(identity.tenantId, linkId);
      if (
        !record ||
        record.ticketHash !== attempt ||
        !matchesActor(record, identity) ||
        !['pending', 'accepted'].includes(record.state) ||
        record.ticketExpiresAtMs <= now() ||
        (originIdentity(record).channelId !== identity.channelId &&
          !(await deps.channelIsCurrent(identity))) ||
        !(await deps.channelIsCurrent(originIdentity(record)))
      )
        return failure('changed');
      const sanitizedHandle = sanitizeSlackActorHandle(actorHandle);
      if (sanitizedHandle && record.actorHandle !== sanitizedHandle) {
        await deps.storage.updateChannelIdentityHandle({
          tenantId: record.tenantId,
          linkId: record.linkId,
          revision: record.revision,
          actorHandle: sanitizedHandle,
        });
      }
      const saved = await deps.storage.saveChannelIdentityReply(record, {
        encryptedUrl: await deps.reply.encrypt(url),
        attempt,
        expiresAtMs: Math.min(record.ticketExpiresAtMs, now() + SLACK_REPLY_LIFETIME_MS),
      });
      if (!saved) {
        const existing = await deps.storage.readChannelLink(identity.tenantId, linkId);
        if (
          !existing?.slackReply ||
          existing.ticketHash !== attempt ||
          !matchesActor(existing, identity)
        )
          return failure('changed');
      }
      return { ok: true, value: null };
    },
    async issue(
      identity: ChannelExternalIdentity,
      options?: ChannelLinkIssueOptions,
    ): Promise<ChannelIdentityResult<ChannelLinkTicket>> {
      if (!deps.publicBaseUrl) return failure('unavailable');
      if (!identity.appId) return failure('forbidden');
      if (!(await deps.channelIsCurrent(identity))) return failure('changed');
      const originAppVerified = await deps.isTrustedLinkOrigin?.(identity);
      if (originAppVerified === false) return failure('forbidden');
      const currentTime = now();
      const lookup = await deps.storage.readWorkspaceIdentity(
        identity.tenantId,
        identity.teamId,
        identity.appId,
        identity.externalUserId,
        currentTime,
        identity.channelId,
      );
      let existing: ChannelIdentityRecord | null = null;
      if (lookup.kind === 'workspace' && !lookup.hasLegacyConflict) existing = lookup.record;
      else if (
        lookup.kind === 'legacy' &&
        (lookup.record.state === 'active' || matchesActor(lookup.record, identity))
      )
        existing = lookup.record;
      if (existing && existing.userId != null) {
        if (
          existing.state === 'active' &&
          existing.expiresAtMs > currentTime &&
          (await workspaceAvailable(existing, existing.userId))
        )
          return failure('already_linked');
        if (
          existing.state === 'accepted' &&
          existing.ticketExpiresAtMs > currentTime &&
          (await permitted(existing, existing.userId))
        )
          return failure('already_linked');
      }
      // Validate only when issuing a link, before any ticket is persisted.
      const base = new URL(deps.publicBaseUrl);
      if (
        !['https:', 'http:'].includes(base.protocol) ||
        base.username ||
        base.password ||
        base.hash ||
        base.search ||
        (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
      ) {
        throw new Error('Channel link origin must be HTTPS or loopback HTTP');
      }
      const existingWorkspace = lookup.kind === 'workspace' ? lookup.record : null;
      const secret = nonce();
      const ticketHash = hash(secret);
      const expiry = currentTime + (await lifetime('ticketLifetimeMs'));
      const actorHandle =
        sanitizeSlackActorHandle(options?.actorHandle) ?? existingWorkspace?.actorHandle;
      let originExternalChannelId: string | undefined;
      if (isSlackConversationId(options?.originExternalChannelId)) {
        originExternalChannelId = options.originExternalChannelId;
      } else if (isSlackConversationId(options?.pendingPrompt?.externalChannelId)) {
        originExternalChannelId = options.pendingPrompt.externalChannelId;
      }
      let pendingPrompt: ChannelIdentityPendingPrompt | undefined;
      if (options?.pendingPrompt) {
        const prompt = options.pendingPrompt;
        if (
          prompt.channelId !== identity.channelId ||
          prompt.channelRevision !== identity.channelRevision ||
          prompt.agentId !== identity.agentId ||
          prompt.actor.teamId !== identity.teamId ||
          prompt.actor.appId !== identity.appId ||
          prompt.actor.externalUserId !== identity.externalUserId
        ) {
          return failure('forbidden');
        }
        pendingPrompt = {
          ...prompt,
          attempt: ticketHash,
          expiresAtMs: expiry,
        };
      }
      const workspaceIdentity: ChannelExternalIdentity = {
        ...identity,
        appId: identity.appId,
        channelId: workspaceIdentityChannelId(identity.teamId, identity.appId),
      };
      const record: ChannelIdentityRecord = {
        tenantId: identity.tenantId,
        identity: workspaceIdentity,
        scope: 'workspace',
        originChannelId: identity.channelId,
        ...(originAppVerified === true && { originAppVerified }),
        ...(originExternalChannelId ? { originExternalChannelId } : {}),
        linkId: existingWorkspace?.linkId ?? nonce(),
        revision: nonce(),
        state: 'pending',
        ticketHash,
        ticketExpiresAtMs: expiry,
        expiresAtMs: expiry,
        ...(actorHandle ? { actorHandle } : {}),
        ...(pendingPrompt ? { pendingPrompt } : {}),
      };
      if (!(await deps.storage.saveChannelIdentity(record, existingWorkspace?.revision ?? null)))
        return failure('changed');
      const url = new URL('channels/link', base.href.endsWith('/') ? base : `${base.href}/`);
      url.hash = secret;
      return {
        ok: true,
        value: {
          url: url.href,
          expiresAtMs: expiry,
          linkId: record.linkId,
          attempt: record.ticketHash,
        },
      };
    },
    /** `describe` says more about a Slack account nobody linked yet, given where it asked. */
    async preview(
      principal: ChannelLinkPrincipal,
      secret: string,
      describe?: (
        origin: ChannelExternalIdentity,
      ) => Promise<Pick<ChannelLinkView, 'actorName' | 'emailMatches' | 'requiresSlackReconnect'>>,
    ): Promise<ChannelIdentityResult<ChannelLinkView>> {
      const record = await ticket(principal, secret);
      if (!record || record.state === 'revoked') return failure('invalid_ticket');
      if (record.ticketExpiresAtMs <= now()) return failure('expired');
      if (record.userId && record.userId !== principal.userId) return failure('forbidden');
      const ok =
        record.state === 'active'
          ? await workspaceAvailable(record, principal.userId)
          : await permitted(record, principal.userId);
      if (!ok) return failure('forbidden');
      if (record.state === 'accepted' || record.state === 'active') await updateReply(record);
      const names = await deps.storage.readSlackTeamNames(principal.tenantId, [
        record.identity.teamId,
      ]);
      const workspaceName = names.get(record.identity.teamId);
      const details = record.state === 'pending' ? await describe?.(originIdentity(record)) : {};
      return { ok: true, value: { ...view(record, now(), { workspaceName }), ...details } };
    },
    async accept(
      principal: ChannelLinkPrincipal,
      secret: string,
      expectedRevision: string,
    ): Promise<ChannelIdentityResult<ChannelLinkView>> {
      const record = await ticket(principal, secret);
      if (!record) return failure('invalid_ticket');
      if (record.ticketExpiresAtMs <= now()) return failure('expired');
      if (record.state !== 'pending' || record.revision !== expectedRevision)
        return failure('changed');
      if (!(await permitted(record, principal.userId))) return failure('forbidden');
      if (!(await deps.verifyLinkAccount(originIdentity(record), principal.userId))) {
        return failure('forbidden');
      }
      const accepted: ChannelIdentityRecord = {
        ...record,
        state: 'accepted',
        revision: nonce(),
        userId: principal.userId,
        accountLabel: principal.accountLabel.slice(0, 200),
      };
      if (!(await deps.storage.saveChannelIdentity(accepted, record.revision)))
        return failure('changed');
      await updateReply(accepted);
      const names = await deps.storage.readSlackTeamNames(principal.tenantId, [
        accepted.identity.teamId,
      ]);
      const workspaceName = names.get(accepted.identity.teamId);
      return { ok: true, value: view(accepted, now(), { workspaceName }) };
    },
    /** Called only after trusted Slack ingress verifies this exact external actor. */
    async confirm(
      identity: ChannelExternalIdentity,
      linkId: string,
      expectedRevision: string,
      options?: { actorHandle?: string },
    ): Promise<ChannelIdentityResult<ChannelLinkConfirmResult>> {
      const record = await deps.storage.readChannelLink(identity.tenantId, linkId);
      if (!record || !matchesActor(record, identity)) return failure('forbidden');
      if (record.state !== 'accepted' || record.revision !== expectedRevision || !record.userId)
        return failure('changed');
      const currentTime = now();
      if (record.ticketExpiresAtMs <= currentTime) return failure('expired');
      if (
        originIdentity(record).channelId !== identity.channelId &&
        !(await deps.channelIsCurrent(identity))
      )
        return failure('forbidden');
      if (!(await permitted(record, record.userId))) return failure('forbidden');
      if (!(await deps.verifyLinkAccount(originIdentity(record), record.userId))) {
        return failure('forbidden');
      }
      const actorHandle = sanitizeSlackActorHandle(options?.actorHandle) ?? record.actorHandle;
      const active: ChannelIdentityRecord = {
        ...record,
        state: 'active',
        revision: nonce(),
        expiresAtMs: currentTime + (await lifetime('linkLifetimeMs')),
        lastUsedAtMs: currentTime,
        ...(actorHandle ? { actorHandle } : {}),
      };
      if (!(await deps.storage.saveChannelIdentity(active, record.revision)))
        return failure('changed');
      await deps.storage.clearChannelIdentityReply(
        active.tenantId,
        active.linkId,
        active.ticketHash,
      );
      if (active.scope === 'workspace' && active.identity.appId) {
        await deps.storage.retireLegacyChannelIdentitiesForWorkspaceActor(
          active.tenantId,
          active.identity.teamId,
          active.identity.appId,
          active.identity.externalUserId,
          active.linkId,
        );
      }

      let replayed = false;
      let replayedAttachments = false;
      const claimed = await deps.storage.claimChannelPendingPrompt({
        tenantId: active.tenantId,
        linkId: active.linkId,
        revision: active.revision,
        userId: record.userId,
        attempt: active.ticketHash,
        now: currentTime,
      });
      if (claimed) {
        try {
          if (
            deps.replayPendingPrompt &&
            claimed.actor.teamId === active.identity.teamId &&
            (!active.identity.appId || claimed.actor.appId === active.identity.appId) &&
            claimed.actor.externalUserId === active.identity.externalUserId &&
            claimed.expiresAtMs > currentTime
          ) {
            replayed = await deps.replayPendingPrompt(claimed, {
              userId: record.userId,
              linkId: active.linkId,
              linkRevision: active.revision,
            });
            replayedAttachments = Boolean(replayed && claimed.attachments);
          }
        } catch {
          // Link activation already committed; a failed replay must never roll back consent.
          replayed = false;
          replayedAttachments = false;
        } finally {
          await deps.storage.clearChannelPendingPrompt(
            active.tenantId,
            active.linkId,
            active.ticketHash,
            replayed ? { replayed: true, attachments: replayedAttachments } : undefined,
          );
        }
      } else if (record.pendingPromptMeta) {
        await deps.storage.clearChannelPendingPrompt(
          active.tenantId,
          active.linkId,
          active.ticketHash,
        );
      }

      return {
        ok: true,
        value: {
          identity,
          linkId,
          revision: active.revision,
          ...(active.scope ? { scope: active.scope } : {}),
          userId: record.userId,
          expiresAtMs: active.expiresAtMs,
          lastUsedAtMs: currentTime,
          ...(active.actorHandle ? { actorHandle: active.actorHandle } : {}),
          ...(replayed ? { replayed: true } : {}),
          ...(replayedAttachments ? { replayedAttachments: true } : {}),
        },
      };
    },
    async inspectActor(
      identity: ChannelExternalIdentity,
      options?: { actorHandle?: string },
    ): Promise<ChannelIdentityResult<ChannelLinkView | null>> {
      if (!identity.appId) return failure('forbidden');
      if (!(await deps.channelIsCurrent(identity))) return failure('changed');
      const currentTime = now();
      const lookup = await deps.storage.readWorkspaceIdentity(
        identity.tenantId,
        identity.teamId,
        identity.appId,
        identity.externalUserId,
        currentTime,
        identity.channelId,
      );
      if (lookup.kind === 'none' || lookup.kind === 'conflict') return { ok: true, value: null };
      if (
        lookup.kind === 'workspace' &&
        lookup.hasLegacyConflict &&
        lookup.record.state === 'active'
      )
        return { ok: true, value: null };
      const record = lookup.record;
      if (
        lookup.kind === 'legacy' &&
        record.state !== 'active' &&
        !matchesActor(record, identity)
      ) {
        return { ok: true, value: null };
      }
      const sanitizedHandle = sanitizeSlackActorHandle(options?.actorHandle);
      if (sanitizedHandle && record.actorHandle !== sanitizedHandle) {
        await deps.storage.updateChannelIdentityHandle({
          tenantId: record.tenantId,
          linkId: record.linkId,
          revision: record.revision,
          actorHandle: sanitizedHandle,
        });
        record.actorHandle = sanitizedHandle;
      }
      return { ok: true, value: await currentView(record) };
    },
    /** Re-run at admission AND continuation; callers must bind this exact revision to their run. */
    async resolve(
      identity: ChannelExternalIdentity,
      expectedRevision?: string,
      options?: ChannelResolveOptions,
    ): Promise<ChannelIdentityResult<ChannelLink>> {
      if (!identity.appId) return failure('forbidden');
      const currentTime = now();
      const lookup = await deps.storage.readWorkspaceIdentity(
        identity.tenantId,
        identity.teamId,
        identity.appId,
        identity.externalUserId,
        currentTime,
        identity.channelId,
      );
      if (
        lookup.kind === 'none' ||
        lookup.kind === 'conflict' ||
        (lookup.kind === 'workspace' && lookup.hasLegacyConflict)
      )
        return failure('changed');
      const record = lookup.record;
      if (record.state === 'revoked') return failure('revoked');
      if (record.state !== 'active' || !record.userId) return failure('confirmation_required');
      if (expectedRevision && record.revision !== expectedRevision) return failure('changed');
      if (record.expiresAtMs <= currentTime) return failure('expired');
      const elsewhere =
        record.scope === 'workspace' && record.originChannelId !== identity.channelId;
      const [allowed, trusted] = await Promise.all([
        permittedForIdentity(identity, record.userId, options?.unanswered),
        !elsewhere || hasTrustedOrigin(record, options?.unanswered),
      ]);
      if (!allowed || !trusted) return failure('forbidden');
      // Only direct user-initiated Slack activity slides expiration; background checks stay read-only.
      const slid =
        options?.slide === true
          ? await slideExpiry(record, currentTime)
          : { expiresAtMs: record.expiresAtMs, lastUsedAtMs: record.lastUsedAtMs };
      return {
        ok: true,
        value: {
          identity,
          linkId: record.linkId,
          revision: record.revision,
          ...(record.scope ? { scope: record.scope } : {}),
          userId: record.userId,
          expiresAtMs: slid.expiresAtMs,
          ...(slid.lastUsedAtMs != null ? { lastUsedAtMs: slid.lastUsedAtMs } : {}),
          ...(record.actorHandle ? { actorHandle: record.actorHandle } : {}),
        },
      };
    },
    async list(principal: ChannelLinkPrincipal): Promise<ChannelLinkView[]> {
      const records = await deps.storage.listChannelLinks(principal.tenantId, principal.userId);
      const names = await deps.storage.readSlackTeamNames(
        principal.tenantId,
        records.map((record) => record.identity.teamId),
      );
      return Promise.all(
        records.map((record) =>
          currentView(record, { workspaceName: names.get(record.identity.teamId) }),
        ),
      );
    },
    /** Current views for one keyset page, with the Slack team name when its workspace is active. */
    async page(
      principal: ChannelLinkPrincipal,
      after: string | undefined,
      limit: number,
    ): Promise<{ views: Array<ChannelLinkView & { teamName?: string }>; next: string | null }> {
      const page = await deps.storage.pageChannelLinks(
        principal.tenantId,
        principal.userId,
        after,
        limit,
      );
      const [views, names] = await Promise.all([
        Promise.all(page.records.map((record) => currentView(record))),
        deps.storage.readSlackTeamNames(
          principal.tenantId,
          page.records.map((record) => record.identity.teamId),
        ),
      ]);
      return {
        views: views.map((item) => {
          const teamName = names.get(item.identity.teamId);
          return teamName ? { ...item, teamName } : item;
        }),
        next: page.next,
      };
    },
    /**
     * Stored counts, plus unexpired active rows the link page shows as unavailable (channel no
     * longer current or agent access revoked). Checks up to `cap` rows in pages of `limit`; rows
     * past the cap are unchecked and count as needing attention.
     */
    async tally(
      principal: ChannelLinkPrincipal,
      limit: number,
      cap: number,
    ): Promise<{ total: number; active: number; attention: number }> {
      const counts = await deps.storage.countChannelLinks(
        principal.tenantId,
        principal.userId,
        now(),
      );
      let seen = 0;
      let unavailable = 0;
      let after: string | undefined;
      while (seen < Math.min(counts.active, cap)) {
        const page = await deps.storage.pageChannelLinks(
          principal.tenantId,
          principal.userId,
          after,
          Math.min(limit, cap - seen),
          now(),
        );
        if (!page.records.length) break;
        seen += page.records.length;
        const views = await Promise.all(page.records.map((record) => currentView(record)));
        unavailable += views.filter((item) => item.state === 'unavailable').length;
        if (!page.next) break;
        after = page.next;
      }
      return {
        ...counts,
        attention: counts.attention + unavailable + Math.max(0, counts.active - seen),
      };
    },
    /**
     * Reads the whole unexpired active snapshot first in pages of `limit`, confirms its size, then
     * revokes exactly those (row, revision) pairs in one update. Nothing is read after the first write, so rows created or
     * renewed meanwhile are never matched.
     */
    async revokeAll(
      principal: ChannelLinkPrincipal,
      expectedActiveCount: number,
      limit: number,
      cap: number,
    ): Promise<
      { ok: true; revoked: number } | { ok: false; activeCount: number } | { ok: false; cap: true }
    > {
      const records: ChannelIdentityRecord[] = [];
      let after: string | undefined;
      do {
        const page = await deps.storage.pageChannelLinks(
          principal.tenantId,
          principal.userId,
          after,
          limit,
          now(),
        );
        records.push(...page.records);
        if (records.length > cap) return { ok: false, cap: true };
        after = page.next ?? undefined;
      } while (after);
      if (records.length !== expectedActiveCount) return { ok: false, activeCount: records.length };
      const revoked = await deps.storage.revokeChannelLinks(
        { tenantId: principal.tenantId, userId: principal.userId },
        records.map((record) => ({
          linkId: record.linkId,
          revision: record.revision,
          channelId: record.identity.channelId,
        })),
        nonce(),
      );
      return { ok: true, revoked };
    },
    async revoke(
      principal: ChannelLinkPrincipal,
      linkId: string,
      expectedRevision: string,
    ): Promise<ChannelIdentityResult<ChannelLinkView>> {
      const record = await deps.storage.readChannelLink(principal.tenantId, linkId);
      if (!record || record.userId !== principal.userId) return failure('forbidden');
      if (record.revision !== expectedRevision) return failure('changed');
      const revoked: ChannelIdentityRecord = { ...record, state: 'revoked', revision: nonce() };
      if (
        !(await deps.storage.revokeChannelIdentity(
          {
            tenantId: principal.tenantId,
            userId: principal.userId,
            linkId,
            revision: expectedRevision,
          },
          revoked.revision,
        ))
      )
        return failure('changed');
      return { ok: true, value: view(revoked, now()) };
    },
  };
}
