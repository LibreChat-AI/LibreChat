export const integrationProviders = ['github', 'linear', 'gitlab', 'bitbucket'] as const;
export type IntegrationProvider = (typeof integrationProviders)[number];

export const DEFAULT_INTEGRATION_HOSTS: Readonly<Record<IntegrationProvider, string>> = {
  github: 'github.com',
  linear: 'linear.app',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
};

export const integrationClients = ['oauth_app', 'github_app', 'token'] as const;
export type IntegrationClient = (typeof integrationClients)[number];

export const integrationFeatures = ['pulls', 'events', 'tools'] as const;
export type IntegrationFeature = (typeof integrationFeatures)[number];
export type IntegrationFeatureFlags = Record<IntegrationFeature, boolean>;

export const integrationAccountStatuses = [
  'active',
  'missing_permission',
  'expired',
  'reconnect',
] as const;
export type IntegrationAccountStatus = (typeof integrationAccountStatuses)[number];

export const integrationAccountReasons = [
  'missing_scope',
  'invalid_grant',
  'unauthorized',
  'refresh_expired',
  'client_changed',
  'host_changed',
  'kind_changed',
  'revoked',
] as const;
export type IntegrationAccountReason = (typeof integrationAccountReasons)[number];

export const integrationTokenTypes = ['pr_oauth', 'integration_oauth'] as const;
export type IntegrationTokenType = (typeof integrationTokenTypes)[number];

export const DEFAULT_INTEGRATION_MAX_ACCOUNTS = 5;
export const DEFAULT_INTEGRATION_FLOW_MINUTES = 10;
export const DEFAULT_INTEGRATION_REQUEST_SECONDS = 10;
export const DEFAULT_INTEGRATION_RETENTION_DAYS = 180;
export const INTEGRATION_ACCOUNT_ID_MAX_LENGTH = 128;
export const INTEGRATION_PROFILE_FIELD_MAX_LENGTH = 256;
export const INTEGRATION_SCOPE_MAX_LENGTH = 64;
export const INTEGRATION_SCOPES_MAX = 32;

const INTEGRATION_HOST = /^(?=[a-z0-9])[a-z0-9.-]*[a-z0-9](?::[0-9]{1,5})?$/;

/** Normalizes a provider host (lowercased, trimmed, `:443` stripped), or `null` if invalid/disallowed. */
export function normalizeIntegrationHost(
  provider: IntegrationProvider,
  host?: string,
): string | null {
  if (host == null) return DEFAULT_INTEGRATION_HOSTS[provider];
  const value = host.trim().toLowerCase();
  if (!value || value.length > 253 || !INTEGRATION_HOST.test(value)) return null;
  const [name, port] = value.split(':');
  const num = port == null ? null : Number(port);
  if (num != null && (num < 1 || num > 65535)) return null;
  const norm = num == null || num === 443 ? name : `${name}:${num}`;
  if (
    (provider === 'linear' || provider === 'bitbucket') &&
    norm !== DEFAULT_INTEGRATION_HOSTS[provider]
  ) {
    return null;
  }
  return norm;
}

export interface IntegrationProviderAccount {
  id: string;
  login?: string;
  name?: string;
  avatar?: string;
}

export interface IntegrationCredentialRef {
  type: IntegrationTokenType;
  scope: string;
  identifier: string;
  /** The grant this account was linked to, for a token row another flow may replace (`pr_oauth`). */
  lineage?: string;
  /** Pull request sign-in generation at link time. A new sign-in reuses the same scope. */
  generation?: string;
  /** A linked pull request sign-in superseded by direct consent for the same identity. */
  legacyLineage?: string;
}

export interface IntegrationAccount {
  id: string;
  user: string;
  tenantId?: string;
  provider: IntegrationProvider;
  host: string;
  account: IntegrationProviderAccount;
  client: IntegrationClient;
  clientId?: string;
  scopes: string[];
  features: IntegrationFeatureFlags;
  defaults: IntegrationFeatureFlags;
  status: IntegrationAccountStatus;
  disconnecting?: boolean;
  disconnectFailed?: boolean;
  reason?: IntegrationAccountReason;
  checkedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** A provider users can sign in with on this deployment, and the features it may serve. */
export interface IntegrationProviderInfo {
  provider: IntegrationProvider;
  host: string;
  client: Exclude<IntegrationClient, 'token'>;
  features: IntegrationFeature[];
}

/** An account as its owner sees it: the stored record plus what each feature that is on lacks. */
export interface IntegrationAccountView extends IntegrationAccount {
  /** The popup that requested event setup, preserved across unrelated sign-ins. */
  flowId?: string;
  /** This account represents the current pull request OAuth grant. */
  linked?: boolean;
  missing: Partial<Record<IntegrationFeature, string[]>>;
}

export interface TIntegrationList {
  providers: IntegrationProviderInfo[];
  accounts: IntegrationAccountView[];
  cleanupFailed?: boolean;
  cleanupNotice?: string;
}

export interface TIntegrationConnectStart {
  url: string;
  flowId: string;
  expiresInSeconds: number;
}

export interface TIntegrationDisconnect {
  /** Whether the provider confirmed the grant was revoked; false when it was only removed here. */
  revoked: boolean;
  pending?: boolean;
}
