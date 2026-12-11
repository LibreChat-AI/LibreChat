import type {
  ChannelProviderLinksPage,
  ChannelProviderSummary,
  ChannelLinkProvider,
  ChannelLinksRevoked,
  ChannelLinkRevoked,
} from 'librechat-data-provider';
import type { ChannelLinkPrincipal } from '../identity';

export type ChannelLinkFailure = 'invalid_input' | 'changed' | 'unavailable';
export type ChannelLinkResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: ChannelLinkFailure } };
export type ChannelLinksRevokeResult =
  | ChannelLinkResult<ChannelLinksRevoked>
  | { ok: false; error: { code: 'changed'; activeCount: number } };

/** One provider's account links; `limit` bounds every database scan the call makes. */
export interface ChannelLinkAdapter {
  provider: ChannelLinkProvider;
  /** Null when the user has no rows for this provider. */
  /** Counts in batches of `limit`; rows past `cap` are counted as needing attention. */
  summary(
    principal: ChannelLinkPrincipal,
    limit: number,
    cap: number,
  ): Promise<ChannelProviderSummary | null>;
  page(
    principal: ChannelLinkPrincipal,
    cursor: string | undefined,
    limit: number,
  ): Promise<ChannelLinkResult<ChannelProviderLinksPage>>;
  revoke(
    principal: ChannelLinkPrincipal,
    linkId: string,
    revision: string,
  ): Promise<ChannelLinkResult<ChannelLinkRevoked>>;
  /** Revokes the confirmed snapshot read in pages of `limit`; a snapshot above `cap` is refused. */
  revokeAll(
    principal: ChannelLinkPrincipal,
    expectedActiveCount: number,
    limit: number,
    cap: number,
  ): Promise<ChannelLinksRevokeResult>;
}

export const linkCursor: RegExp = /^[a-f0-9]{24}$/;

export function summarize(
  provider: ChannelLinkProvider,
  counts: { total: number; active: number; attention: number },
): ChannelProviderSummary | null {
  if (!counts.total) return null;
  let status: ChannelProviderSummary['status'] = 'inactive';
  if (counts.attention > 0) status = 'attention';
  else if (counts.active > 0) status = 'active';
  return {
    provider,
    activeCount: counts.active,
    attentionCount: counts.attention,
    totalCount: counts.total,
    status,
  };
}
