import { math } from '../utils/math';

/**
 * Default of `REFRESH_TOKEN_GRACE_MS`, how long a refresh may still present the token that a
 * rotation replaced. Tabs share one refresh cookie, so one tab can send it while another tab's
 * refresh is replacing it. The window only has to outlast such a request, like the OpenID
 * refresh-token bridge's `OPENID_REFRESH_BRIDGE_GRACE_MS`.
 */
const DEFAULT_ROTATION_GRACE_MS = 60_000;

/** The `REFRESH_TOKEN_GRACE_MS` window, read per call like `SESSION_EXPIRY`. */
export const getRefreshGraceMs = (): number =>
  math(process.env.REFRESH_TOKEN_GRACE_MS, DEFAULT_ROTATION_GRACE_MS);
