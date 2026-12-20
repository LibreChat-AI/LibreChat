/** Access tokens are refreshed this long before Google's expiry, so a call never starts on a dying token */
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Reads the Google tokens of an integration from either stored layout: nested `config.tokens`
 * (Sheets, YouTube) or flat fields on `config` (Gmail, older YouTube records).
 * @param {Object} [config] - Integration config
 * @returns {{ access_token?: string, refresh_token?: string, token_type?: string, expiry_date?: number, scope?: string }}
 */
function readStoredTokens(config = {}) {
  const tokens = config.tokens ?? {};
  return {
    access_token: tokens.access_token ?? config.accessToken,
    refresh_token: tokens.refresh_token ?? config.refreshToken,
    token_type: tokens.token_type ?? config.tokenType,
    expiry_date: tokens.expiry_date ?? config.expiryDate,
    scope: tokens.scope ?? config.scope,
  };
}

/**
 * Whether an integration's connection is over: its app-level window (`config.expiresAt`, from
 * GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES) has passed, or its access token has expired with no refresh
 * token to renew it. An expired access token that can be refreshed does not end the connection.
 * @param {Object} integration - Integration document
 * @returns {{ isExpired: boolean, reason: string, expiresAt: number|undefined }}
 */
function checkIntegrationExpiry(integration) {
  const now = Date.now();
  const config = integration?.config ?? {};
  const appLevelExpiry = config.expiresAt;

  if (appLevelExpiry && now > appLevelExpiry) {
    return { isExpired: true, reason: 'app-level', expiresAt: appLevelExpiry };
  }

  const { refresh_token, expiry_date } = readStoredTokens(config);
  if (expiry_date && now >= expiry_date && !refresh_token) {
    return { isExpired: true, reason: 'google-access-token', expiresAt: expiry_date };
  }

  return { isExpired: false, reason: 'valid', expiresAt: appLevelExpiry };
}

/**
 * Whether the access token has expired, or is about to, and a refresh token can renew it
 * @param {Object} integration - Integration document
 * @returns {boolean}
 */
function needsAccessTokenRefresh(integration) {
  const { refresh_token, expiry_date } = readStoredTokens(integration?.config);
  return (
    !!refresh_token && !!expiry_date && Date.now() >= expiry_date - ACCESS_TOKEN_REFRESH_MARGIN_MS
  );
}

/** Google refuses a refresh token the user revoked (or that expired) with `invalid_grant` */
const isRevokedGrantError = (error) => /invalid_grant/i.test(error?.message ?? '');

/**
 * Expiry check for status and list paths: an access token that has expired but can be refreshed
 * is refreshed now, so the connection is reported as live. A refresh Google refuses ends the
 * connection; any other refresh failure leaves it live for the next use to retry.
 * @param {Object} integration - Integration document
 * @param {(integration: Object) => Promise<unknown>} refresh - The service's token refresh
 * @returns {Promise<{ isExpired: boolean, reason: string, expiresAt: number|undefined }>}
 */
async function resolveIntegrationExpiry(integration, refresh) {
  const expiryCheck = checkIntegrationExpiry(integration);
  if (expiryCheck.isExpired || !needsAccessTokenRefresh(integration)) {
    return expiryCheck;
  }
  try {
    await refresh(integration);
    return expiryCheck;
  } catch (error) {
    if (isRevokedGrantError(error)) {
      return { isExpired: true, reason: 'refresh-revoked', expiresAt: Date.now() };
    }
    return expiryCheck;
  }
}

module.exports = {
  readStoredTokens,
  isRevokedGrantError,
  checkIntegrationExpiry,
  needsAccessTokenRefresh,
  resolveIntegrationExpiry,
};
