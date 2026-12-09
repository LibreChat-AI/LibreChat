import { isMarketplaceEnabled } from 'librechat-data-provider';
import { logger, SystemCapabilities } from '@librechat/data-schemas';
import type { TStartupConfig, TMarketplaceConfigInput } from 'librechat-data-provider';
import type { HasCapabilityFn } from '~/middleware/capabilities';

export interface MarketplaceStartupParams {
  /** The resolved app config's `marketplace` section. */
  config?: TMarketplaceConfigInput | null;
  /** The authenticated user as `req.user` carries it. */
  user?: {
    id?: string;
    _id?: { toString(): string };
    role?: string;
    tenantId?: string;
    idOnTheSource?: string | null;
  } | null;
  hasCapability: HasCapabilityFn;
}

/**
 * What the startup config tells a signed-in client about Marketplace v2: whether it is on, and
 * whether the caller moderates it. The moderation flag only gates the review page; the routes
 * still check `manage:marketplace` themselves.
 */
export async function resolveMarketplaceStartup(
  params: MarketplaceStartupParams,
): Promise<Pick<TStartupConfig, 'marketplaceV2' | 'marketplaceModerator'>> {
  const { user } = params;
  const id = user?.id ?? user?._id?.toString();
  if (!isMarketplaceEnabled({ marketplace: params.config ?? undefined }) || !user || !id) {
    return { marketplaceV2: false, marketplaceModerator: false };
  }
  try {
    const moderator = await params.hasCapability(
      {
        id,
        role: user.role ?? '',
        tenantId: user.tenantId,
        idOnTheSource: user.idOnTheSource ?? null,
      },
      SystemCapabilities.MANAGE_MARKETPLACE,
    );
    return { marketplaceV2: true, marketplaceModerator: moderator };
  } catch (error) {
    logger.warn('[marketplace] moderator capability check failed', error);
    return { marketplaceV2: true, marketplaceModerator: false };
  }
}
