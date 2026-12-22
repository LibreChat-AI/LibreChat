import { ListingErrorCodes, ModerationErrorCodes } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { readFailure } from '~/data-provider/Marketplace/publish';

const KEYS: Record<string, TranslationKeys> = {
  [ListingErrorCodes.SECRET_DETECTED]: 'com_marketplace_error_secret',
  [ListingErrorCodes.CONTENT_BLOCKED]: 'com_marketplace_error_blocked',
  [ListingErrorCodes.FIELD_UNSUPPORTED]: 'com_marketplace_error_field',
  [ListingErrorCodes.TRANSPORT_UNSUPPORTED]: 'com_marketplace_error_transport',
  [ListingErrorCodes.HOST_UNRESOLVED]: 'com_marketplace_error_host',
  [ListingErrorCodes.BINARY_FILE]: 'com_marketplace_error_binary',
  [ListingErrorCodes.FILE_TOO_LARGE]: 'com_marketplace_error_size',
  [ListingErrorCodes.VERSION_TOO_LARGE]: 'com_marketplace_error_size',
  [ListingErrorCodes.LIMIT_REACHED]: 'com_marketplace_error_publish_limit',
  [ListingErrorCodes.NAME_RESERVED]: 'com_marketplace_error_name',
  [ListingErrorCodes.KIND_DISABLED]: 'com_marketplace_error_kind',
  [ListingErrorCodes.SOURCE_UNAVAILABLE]: 'com_marketplace_error_source',
  [ListingErrorCodes.CATALOG_REQUIRED]: 'com_marketplace_error_catalog',
  [ListingErrorCodes.SERVER_UNAVAILABLE]: 'com_marketplace_error_server_check',
  [ListingErrorCodes.FORBIDDEN]: 'com_marketplace_error_no_access',
  [ListingErrorCodes.NOT_FOUND]: 'com_marketplace_error_not_found',
  [ListingErrorCodes.PREVIEW_CHANGED]: 'com_marketplace_error_preview_changed',
  [ListingErrorCodes.REMOVED]: 'com_marketplace_error_removed',
  [ListingErrorCodes.NOT_PUBLISHED]: 'com_marketplace_error_not_published',
  [ListingErrorCodes.DISABLED]: 'com_marketplace_error_disabled',
  [ModerationErrorCodes.NOT_PENDING]: 'com_marketplace_error_not_pending',
  [ModerationErrorCodes.INVALID_STATE]: 'com_marketplace_error_state',
  [ModerationErrorCodes.SELF_APPROVAL_DISABLED]: 'com_marketplace_error_self_approval',
  [ModerationErrorCodes.CAPABILITIES_CHANGED]: 'com_marketplace_error_capabilities_changed',
};

/** The localized message for a failed marketplace request, from the stable code it returned. */
export function marketplaceErrorKey(error: unknown): TranslationKeys {
  const { code } = readFailure(error);
  return (code && KEYS[code]) || 'com_marketplace_error_generic';
}

/** Whether trying the same request again can help: no stable code, or the server's own check was down. */
export function isTransient(error: unknown): boolean {
  const { code } = readFailure(error);
  return code == null || code === ListingErrorCodes.SERVER_UNAVAILABLE;
}
