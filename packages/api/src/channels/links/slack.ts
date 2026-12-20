import { z } from 'zod';
import type { ChannelProviderLink, ChannelLinkView } from 'librechat-data-provider';
import type { createChannelIdentityService } from '../identity';
import type { ChannelLinkAdapter } from './types';
import { linkCursor, summarize } from './types';

const token = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);

function item(view: ChannelLinkView & { teamName?: string }): ChannelProviderLink {
  const isWorkspace = view.scope === 'workspace';
  const base = {
    linkId: view.linkId,
    revision: view.revision,
    scopeType: isWorkspace ? ('workspace' as const) : ('agent' as const),
    ...(!isWorkspace && { agentId: view.identity.agentId }),
    ...(view.state !== 'revoked' && view.actorHandle && { actorHandle: view.actorHandle }),
    ...(view.lastUsedAtMs != null && { lastUsedAtMs: view.lastUsedAtMs }),
    expiresAtMs: view.expiresAtMs,
    ...(view.teamName && { workspaceName: view.teamName }),
  };
  if (view.state === 'accepted')
    return { ...base, state: 'pending', reason: 'awaiting_confirmation' };
  if (view.state === 'unavailable') return { ...base, state: 'unavailable', reason: 'unknown' };
  return { ...base, state: view.state };
}

/** Slack rows are workspace-scoped (or legacy per-agent) identity links owned by the signed-in user. */
export function createSlackLinkAdapter(
  identity: ReturnType<typeof createChannelIdentityService>,
): ChannelLinkAdapter {
  return {
    provider: 'slack',
    async summary(principal, limit, cap) {
      return summarize('slack', await identity.tally(principal, limit, cap));
    },
    async page(principal, cursor, limit) {
      if (cursor !== undefined && !linkCursor.test(cursor))
        return { ok: false, error: { code: 'invalid_input' } };
      const { views, next } = await identity.page(principal, cursor, limit);
      return { ok: true, value: { provider: 'slack', items: views.map(item), nextCursor: next } };
    },
    async revoke(principal, linkId, revision) {
      if (!token.safeParse(linkId).success || !token.safeParse(revision).success)
        return { ok: false, error: { code: 'invalid_input' } };
      const result = await identity.revoke(principal, linkId, revision);
      if (!result.ok) return { ok: false, error: { code: 'changed' } };
      return {
        ok: true,
        value: { provider: 'slack', linkId, state: 'revoked', revision: result.value.revision },
      };
    },
    async revokeAll(principal, expectedActiveCount, limit, cap) {
      const result = await identity.revokeAll(principal, expectedActiveCount, limit, cap);
      if (!result.ok && 'cap' in result) return { ok: false, error: { code: 'unavailable' } };
      if (!result.ok)
        return { ok: false, error: { code: 'changed', activeCount: result.activeCount } };
      return { ok: true, value: { provider: 'slack', revokedCount: result.revoked } };
    },
  };
}
