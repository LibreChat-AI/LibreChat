# OpenID back-channel logout

`registration.openidBackchannelLogout` (see `librechat.example.yaml`) lets the configured OpenID
provider tell LibreChat that a user signed out. The receiver is `POST /oauth/openid/backchannel-logout`.
It identifies a provider session by `(issuer, clientId, sid)` and marks every LibreChat credential
bound to that `sid` as revoked, across tenants, without a tenant-scoped or user-wide cutoff.

LibreChat enforces the logout at the session's next renewal, not on every request.
An access token already issued stays valid until it expires (`SESSION_EXPIRY`, default 15 minutes).
With CloudFront `imageSigning: "cookies"`, signed cookies for inline images and avatars also
stay valid until they expire (`cookieExpiry`, default 1800 seconds). A denied renewal does not
clear them.
When the browser client's renewal request is denied, it signs the user out.

Admin-panel sessions are not covered: an admin-panel OpenID login gets no LibreChat refresh
token, and it renews, if at all, through the provider's refresh token.

A login whose provider session has a `sid` is refused when its callback arrives more than
`callbackGraceMs` after the login started. `callbackGraceMs` is never shorter than the OAuth state
lifetime (`oauthStateTtlMs`) or the OpenID login session lifetime (`SESSION_EXPIRY`, or the
`OPENID_REUSE_MAX_SESSION_AGE_MS` window when it is longer and `OPENID_REUSE_TOKENS` is on). The
login page then asks the user to sign in again.

The receiver verifies logout tokens against the provider's key set and caches that set for
`OPENID_JWKS_URL_CACHE_TIME`. A token signed with a key that the cached set does not have makes
the receiver fetch the set again, at most once per `jwksRefetchIntervalMs` (default 1 second,
maximum 3 seconds). Within that interval after a fetch, the request waits for the rest of the
interval, and all requests that wait share the next fetch, because the key can be a rotated key
that the provider published after the last fetch. So tokens with random key IDs cannot make the
receiver fetch more often than once per interval, and a token is refused with `400` for an
unknown key only after a fetch made for that token. The maximum keeps the wait shorter than
Keycloak's default 5-second request timeout.

The receiver's rate limit (`rateLimit`) counts only requests it rejects (`4xx` answers). Valid
deliveries, deliveries still in progress, and `5xx` answers do not count, so a mass sign-out or a
database outage does not use up the limit.

If OpenID discovery has not finished when a delivery arrives, for example because the provider
was unreachable at startup, the receiver starts a discovery attempt at once and waits for it,
instead of answering `503` until the next scheduled retry. Only one attempt runs at a time.
Within `discoveryRetryIntervalMs` (default 1 second, 100 ms to 3 seconds) of a failed attempt, a
delivery first waits for the rest of that time, and all waiting deliveries share one attempt, so
requests cannot start more than one attempt per interval while the provider is down.

## Provider setup

**Auth0**: enable back-channel logout on the application and set the back-channel logout URL to
`https://<domain>/oauth/openid/backchannel-logout`. Auth0 includes `sid` in logout tokens only
when the application's sessions are session-ID-aware; confirm the initiator you use (global
logout, another connected application in the same browser) actually sends a `sid`-bearing token
before relying on it in enforce mode.

**Keycloak**: set the client's back-channel logout URL to the same endpoint and enable "Backchannel
logout session required" so Keycloak includes `sid`. Verify failed-delivery behavior for the Keycloak version and logout
path you use. The [real-provider tests](../e2e/openid/README.md) observe one failed HTTP delivery
(502) and no retry within 120 seconds on Keycloak 26.1.5. These tests do not show whether later
retries occur. LibreChat can enforce only notifications it receives.

## Rollout

1. Deploy with `mode: 'record'`. The receiver runs and associates sessions with their provider
   session, but a missing or unassociated session still authenticates (fail open). Confirm the
   receiver answers `200` for a real logout and that associations appear as expected before moving
   on.
2. Once every server in the fleet runs this code, switch to `mode: 'enforce'`. From this point, a
   session with no recorded association is treated as legacy and must sign in again on its next
   restoration or renewal; this happens once per session, not repeatedly. Each denial logs
   `[providerSession] renewal denied` with a `reason`: `no_ref` or `missing` for a legacy session,
   `ended` for a back-channel logout, `conflict` for a session bound to another provider session.
   A `503` logs `[providerSession] ... check unavailable` with the database error's `errorName`
   and `errorCode`.
3. Rollback behavior depends on the target mode.
   - Before you roll back the code to a release that does not accept `mode: 'enforce'`, set the
     mode to `record` and apply the configuration. That release rejects `enforce` when it
     validates `librechat.yaml`, so its servers exit at startup.
   - `enforce` back to `record` stops denials for a missing or unassociated session. It still
     denies a session already recorded as revoked.
   - Switching to `off` turns off all checks and database operations once the configuration has
     loaded. Until it loads, an OpenID renewal or login fails closed with `503`. A session
     recorded as revoked is not denied while the mode stays `off`.
   No mode change clears a record's `revokedAt` field. Switching back to `record` or `enforce`
   enforces the same revocations again. Rollback does not delete authentication data.
   A session's existing association survives `off` too: a refresh taken while the mode is `off`
   carries it forward unchanged instead of clearing it. A session created or rotated by the admin
   panel while the mode is `off` has no association; after switching back to `record`, that
   session still authenticates, and after switching back to `enforce`, it must sign in once.
   This carry-forward has a limit: a ProviderSession record expires by a TTL (`expiresAt`).
   Only the `authorize`, `establish`, and `revoke` operations extend that TTL, and none of them
   run while the mode is `off`. So an association or a revocation survives `off` only until its
   record expires, which is about the refresh-token lifetime (`REFRESH_TOKEN_EXPIRY`). If `off`
   stays active longer than that, the record is gone: `record` can no longer deny that session,
   and `enforce` makes it sign in once.
4. In `enforce` mode, a database failure during the final check after the provider issued new
   tokens answers `503`. For a browser renewal (`/api/auth/refresh`) the new tokens are stored
   first, so a retry recovers. For a server-side renewal during a chat (OBO or MCP), the session
   keeps its previous refresh token. With a provider that rotates refresh tokens, the next
   server-side renewal can fail until the browser renews through `/api/auth/refresh`; a renewal
   without a refresh flight can require a new sign-in.
5. A logout notification the provider never delivers (network failure, provider outage, a logout
   path that does not call the configured URL) cannot be enforced; this design does not poll the
   provider to compensate, so coverage is limited to notifications that are actually delivered.

## Admin panel renewal limit

The admin panel renews its OpenID session through `POST /api/admin/oauth/refresh`. The panel's
server makes this call, so every admin who uses one panel shares that server's IP address. The
route therefore has its own limit, `rateLimits.adminRefresh`, separate from the sign-in limit:

```yaml
rateLimits:
  adminRefresh:
    windowMs: 60000 # default: one minute
    max: 30 # default: 30 renewals per window, per client IP address
```

Raise `max` when many admins use the same panel. A rejected renewal answers `429` and logs the
warning `[adminRefreshLimiter] Admin token renewal rate limit exceeded` with the client address,
the window and the limit. The route runs before authentication, so a rejection does not add to a
user's violation score.

## Verifying before production

Test the deployment's actual logout action, including signing out of another application that
shares the same browser session, and confirm: the `sid` LibreChat records at login matches the one
the provider sends at logout; a second browser/session for the same user is unaffected; a refresh
after logout is denied; and signing in again after a denial establishes a new, working session.
Also test a duplicate delivery (must be harmless) and a temporary database outage during logout
(must answer a server error, not a false success).
