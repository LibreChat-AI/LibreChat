const crypto = require('node:crypto');
const { google } = require('googleapis');
const { logger } = require('@librechat/data-schemas');
const { shouldUseSecureCookie } = require('@librechat/api');

/** How long a started connect flow may take to reach its callback */
const STATE_MAX_AGE_MS = 10 * 60 * 1000;
/** Separates this HMAC from other values signed with the same secret */
const STATE_SIGNATURE_CONTEXT = 'librechat:integration-oauth-state';
const STATE_COOKIE_PATH = '/api/integrations';

const signState = (payload) =>
  crypto
    .createHmac('sha256', process.env.JWT_SECRET)
    .update(`${STATE_SIGNATURE_CONTEXT}:${payload}`)
    .digest('base64url');

const signaturesMatch = (expected, provided) => {
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  return (
    expectedBuffer.length === providedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  );
};

/**
 * Get base URL for OAuth redirect from request headers or environment
 * Priority: X-Forwarded-Host (reverse proxy) -> Host (direct) -> DOMAIN_SERVER env -> localhost
 * @param {Object} req - Express request object (optional)
 * @returns {string} Base URL with protocol (e.g., https://chat.example.com)
 */
const getBaseUrl = (req) => {
  try {
    if (req && req.headers) {
      // If behind reverse proxy (nginx, load balancer, etc.)
      if (req.headers['x-forwarded-host']) {
        const protocol = req.headers['x-forwarded-proto'] || 'https';
        return `${protocol}://${req.headers['x-forwarded-host']}`;
      }
      // Direct request - use Host header
      if (req.get && req.get('host')) {
        const protocol = req.protocol || 'https';
        return `${protocol}://${req.get('host')}`;
      }
    }
  } catch (err) {
    logger.warn('[GoogleOAuth] Error detecting base URL from request headers', {
      error: err.message,
    });
  }

  // Fallback to DOMAIN_SERVER environment variable or localhost
  return process.env.DOMAIN_SERVER || 'http://localhost:3080';
};

/**
 * Unified Google Integration OAuth Service
 * Handles OAuth 2.0 authentication flow for all Google API integrations (Gmail, Sheets, Drive, etc.)
 * This replaces the duplicate Gmail and Sheets OAuth services with a single, configurable implementation
 *
 * Option 1 Implementation: Auto-detect base URL from request headers or environment
 */
class GoogleIntegrationOAuthService {
  /**
   * Create a new Google Integration OAuth Service
   * @param {Object} config - Configuration object
   * @param {string} config.serviceName - Name of the service (e.g., 'gmail', 'sheets', 'drive')
   * @param {string} config.clientIdEnvVar - Environment variable name for client ID
   * @param {string} config.clientSecretEnvVar - Environment variable name for client secret
   * @param {string} config.callbackPathEnvVar - Environment variable name for callback path (e.g., GMAIL_OAUTH_CALLBACK_PATH)
   * @param {string} config.scopes - OAuth scopes required for this integration
   */
  constructor(config) {
    this.serviceName = config.serviceName;
    this.stateCookieName = `integration_oauth_${config.serviceName}`;
    this.clientIdEnvVar = config.clientIdEnvVar;
    this.clientSecretEnvVar = config.clientSecretEnvVar;
    this.callbackPathEnvVar = config.callbackPathEnvVar;
    this.scopes = config.scopes;
    this.initializeOAuth();
  }

  /**
   * Check that OAuth credentials are configured in the environment
   * Note: OAuth2 clients are created per call, with the redirect URI of that flow
   */
  initializeOAuth() {
    if (!process.env[this.clientIdEnvVar] || !process.env[this.clientSecretEnvVar]) {
      logger.warn(
        `[GoogleOAuth:${this.serviceName}] OAuth credentials not configured (${this.clientIdEnvVar}/${this.clientSecretEnvVar})`,
      );
      return;
    }

    logger.info(
      `[GoogleOAuth:${this.serviceName}] OAuth credentials configured (redirect URI set dynamically per request)`,
    );
  }

  /**
   * Create a new OAuth2 client for a single operation. Clients are never shared or stored on
   * the service: google-auth-library keeps credentials on the client instance, so a shared one
   * would let concurrent requests read each other's tokens.
   * @param {string} [redirectUri] - Redirect URI of the flow (needed to build auth URLs and exchange codes)
   * @returns {OAuth2Client} New OAuth2 client
   */
  createClient(redirectUri) {
    const clientId = process.env[this.clientIdEnvVar];
    const clientSecret = process.env[this.clientSecretEnvVar];
    if (!clientId || !clientSecret) {
      throw new Error(
        `OAuth client not initialized. Please configure ${this.clientIdEnvVar} and ${this.clientSecretEnvVar}`,
      );
    }
    return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  }

  /**
   * Build the OAuth redirect URI from the request origin and the configured callback path
   * @param {Object} req - Express request object (optional)
   * @returns {string} Redirect URI
   */
  getRedirectUri(req) {
    const callbackPath = process.env[this.callbackPathEnvVar] || '/callback';
    return `${getBaseUrl(req)}${callbackPath}`;
  }

  /**
   * Origin of the app window that opened the connect popup, used as the postMessage target:
   * the origin of the signed redirect URI, which is the origin the user's browser started the
   * flow from (the app and API share it, on whichever hostname the user reached). Falls back to
   * the DOMAIN_CLIENT origin only when the redirect URI is missing or invalid. Any origin in
   * development.
   * @param {string} redirectUri - Redirect URI from the verified state
   * @returns {string} Origin
   */
  getClientOrigin(redirectUri) {
    // The Vite dev server serves the app on a different port from the API
    if (process.env.NODE_ENV === 'development') {
      return '*';
    }
    try {
      return new URL(redirectUri).origin;
    } catch {
      return new URL(process.env.DOMAIN_CLIENT).origin;
    }
  }

  /**
   * Get authorization URL for user to grant access
   * Dynamically detects the base URL from the request or environment.
   * The `state` is signed and its nonce is bound to this browser with an HttpOnly cookie,
   * so a callback only completes in the browser that started the flow. The state also carries
   * the redirect URI, so the code exchange uses exactly the URI this auth request named.
   * @param {string} userId - User ID for state parameter
   * @param {Object} req - Express request object (for domain detection and the state cookie)
   * @returns {string} Authorization URL
   */
  getAuthUrl(userId, req) {
    // Get base URL: auto-detect from request headers, fallback to DOMAIN_SERVER or localhost
    const redirectUri = this.getRedirectUri(req);
    const client = this.createClient(redirectUri);

    logger.info(`[GoogleOAuth:${this.serviceName}] Using redirect URI: ${redirectUri}`);

    const nonce = crypto.randomBytes(16).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ userId, service: this.serviceName, ts: Date.now(), nonce, redirectUri }),
    ).toString('base64url');
    const state = `${payload}.${signState(payload)}`;

    req.res.cookie(this.stateCookieName, nonce, {
      httpOnly: true,
      sameSite: 'lax',
      secure: shouldUseSecureCookie(),
      path: STATE_COOKIE_PATH,
      maxAge: STATE_MAX_AGE_MS,
    });

    const authUrl = client.generateAuthUrl({
      access_type: 'offline', // Request refresh token
      scope: this.scopes,
      state: state,
      prompt: 'consent',
    });

    logger.info(`[GoogleOAuth:${this.serviceName}] Generated auth URL`, { userId });
    return authUrl;
  }

  /**
   * Exchange authorization code for access and refresh tokens
   * @param {string} code - Authorization code from Google
   * @param {string} redirectUri - Redirect URI the auth request used, from the verified state
   * @returns {Promise<Object>} Token object containing access_token, refresh_token, etc.
   */
  async exchangeCodeForTokens(code, redirectUri) {
    const client = this.createClient(redirectUri);

    try {
      logger.info(`[GoogleOAuth:${this.serviceName}] Exchanging code for tokens`);

      const { tokens } = await client.getToken(code);

      logger.info(`[GoogleOAuth:${this.serviceName}] Successfully obtained tokens`, {
        hasAccessToken: !!tokens.access_token,
        hasRefreshToken: !!tokens.refresh_token,
        expiryDate: tokens.expiry_date,
      });

      return tokens;
    } catch (error) {
      logger.error(`[GoogleOAuth:${this.serviceName}] Error exchanging code for tokens`, {
        error: error.message,
        stack: error.stack,
      });
      throw new Error(`Failed to exchange authorization code: ${error.message}`);
    }
  }

  /**
   * Refresh access token using refresh token
   * @param {string} refreshToken - Refresh token
   * @returns {Promise<Object>} New tokens
   */
  async refreshAccessToken(refreshToken) {
    const client = this.createClient();

    try {
      client.setCredentials({
        refresh_token: refreshToken,
      });

      const { credentials } = await client.refreshAccessToken();

      logger.info(`[GoogleOAuth:${this.serviceName}] Successfully refreshed access token`);

      return credentials;
    } catch (error) {
      logger.error(`[GoogleOAuth:${this.serviceName}] Error refreshing access token`, {
        error: error.message,
      });
      throw new Error(`Failed to refresh access token: ${error.message}`);
    }
  }

  /**
   * Verify and decode state parameter: checks the signature, age, service and that the
   * nonce matches the cookie set when this browser started the flow
   * @param {string} state - State parameter from OAuth callback
   * @param {Object} req - Express request object (carries the state cookie)
   * @returns {Object} Decoded state object
   */
  verifyState(state, req) {
    try {
      const [payload, signature, ...rest] = String(state).split('.');
      if (!payload || !signature || rest.length > 0) {
        throw new Error('Malformed state parameter');
      }
      if (!signaturesMatch(signState(payload), signature)) {
        throw new Error('Invalid state signature');
      }

      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const age = Date.now() - decoded.ts;
      if (!(age >= 0 && age <= STATE_MAX_AGE_MS)) {
        throw new Error('State parameter expired');
      }
      if (decoded.service !== this.serviceName) {
        throw new Error(`State service mismatch: ${decoded.service}`);
      }

      const cookieNonce = req?.cookies?.[this.stateCookieName];
      req?.res?.clearCookie(this.stateCookieName, { path: STATE_COOKIE_PATH });
      if (typeof cookieNonce !== 'string' || !signaturesMatch(decoded.nonce, cookieNonce)) {
        throw new Error('State was not started in this browser');
      }

      return decoded;
    } catch (error) {
      logger.error(`[GoogleOAuth:${this.serviceName}] Error verifying state`, {
        error: error.message,
      });
      throw new Error('Invalid state parameter');
    }
  }

  /**
   * Get OAuth2 client with credentials set
   * @param {Object} tokens - Token object with access_token and refresh_token
   * @param {Object} req - Express request object (optional, for domain detection consistency)
   * @returns {OAuth2Client} Configured OAuth2 client
   */
  getAuthenticatedClient(tokens, req) {
    const client = this.createClient(this.getRedirectUri(req));

    client.setCredentials(tokens);

    return client;
  }
}

/**
 * Factory function to create Google Integration OAuth services
 */
function createGoogleIntegrationOAuthService(config) {
  return new GoogleIntegrationOAuthService(config);
}

// Pre-configured Gmail OAuth Service
const gmailOAuthService = createGoogleIntegrationOAuthService({
  serviceName: 'gmail',
  clientIdEnvVar: 'GMAIL_GOOGLE_CLIENT_ID',
  clientSecretEnvVar: 'GMAIL_GOOGLE_CLIENT_SECRET',
  callbackPathEnvVar: 'GMAIL_OAUTH_CALLBACK_PATH',
  scopes: [
    'https://www.googleapis.com/auth/gmail.readonly', // Read-only access to Gmail
    'https://www.googleapis.com/auth/userinfo.email', // Get user email
    'https://www.googleapis.com/auth/userinfo.profile', // Get user profile
  ],
});

// Pre-configured Google Sheets OAuth Service
const sheetsOAuthService = createGoogleIntegrationOAuthService({
  serviceName: 'sheets',
  clientIdEnvVar: 'SHEETS_GOOGLE_CLIENT_ID',
  clientSecretEnvVar: 'SHEETS_GOOGLE_CLIENT_SECRET',
  callbackPathEnvVar: 'SHEETS_OAUTH_CALLBACK_PATH',
  scopes: [
    'https://www.googleapis.com/auth/spreadsheets.readonly', // Read-only access to Sheets
    'https://www.googleapis.com/auth/drive.readonly', // List user's sheets from Drive
    'https://www.googleapis.com/auth/userinfo.email', // Get user email
    'https://www.googleapis.com/auth/userinfo.profile', // Get user profile
  ],
});

// Pre-configured YouTube OAuth Service
const youtubeOAuthService = createGoogleIntegrationOAuthService({
  serviceName: 'youtube',
  clientIdEnvVar: 'YOUTUBE_GOOGLE_CLIENT_ID',
  clientSecretEnvVar: 'YOUTUBE_GOOGLE_CLIENT_SECRET',
  callbackPathEnvVar: 'YOUTUBE_OAUTH_CALLBACK_PATH',
  scopes: [
    'https://www.googleapis.com/auth/youtube.readonly', // Read-only access to YouTube
    'https://www.googleapis.com/auth/youtube.force-ssl', // Secure YouTube access
    'https://www.googleapis.com/auth/userinfo.email', // Get user email
    'https://www.googleapis.com/auth/userinfo.profile', // Get user profile
  ],
});

module.exports = {
  GoogleIntegrationOAuthService,
  createGoogleIntegrationOAuthService,

  // Pre-configured instances (use these in controllers)
  gmailOAuthService,
  sheetsOAuthService,
  youtubeOAuthService,
};
