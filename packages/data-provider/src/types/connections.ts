import { z } from 'zod';
import type { SubscriptionShape } from './subscriptions';
import { INTEGRATION_ACCOUNT_ID_MAX_LENGTH } from './integrations';

/**
 * Providers whose signed deliveries a connection can stand for. `webhook` is a generic source
 * that signs the Standard Webhooks way: it is no install of anyone's app, and it verifies
 * with secrets of its own.
 */
export const connectionProviders = ['github', 'linear', 'webhook'] as const;
export type ConnectionProvider = (typeof connectionProviders)[number];

/** Providers a connection is made to by installing the deployment's app and returning to it. */
export const installProviders = ['github', 'linear'] as const;
export type InstallProvider = (typeof installProviders)[number];

/** `suspended` is the provider's own hold on an install; a removed install has no record. */
export const connectionStatuses = ['active', 'suspended'] as const;
export type ConnectionStatus = (typeof connectionStatuses)[number];

/** A webhook source's display name. */
export const CONNECTION_NAME_MAX_LENGTH = 64;
export const connectionNameSchema = z.string().trim().min(1).max(CONNECTION_NAME_MAX_LENGTH);

/** A source holds one secret, or two while one is being replaced. */
export const WEBHOOK_SECRETS_MAX = 2;
/** How a Standard Webhooks symmetric secret is written: this prefix, then the key in base64. */
export const WEBHOOK_SECRET_PREFIX = 'whsec_';
/** The key a secret holds is 24 to 64 bytes, the bounds the specification gives. */
export const WEBHOOK_SECRET_MIN_BYTES = 24;
export const WEBHOOK_SECRET_MAX_BYTES = 64;

/** Whole groups of four, then at most one padded group: base64 as it is always written out. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** The last character before padding, when the bits it leaves unused are all zero. */
const ENDS = { 1: /[AEIMQUYcgkosw048]=$/, 2: /[AQgw]==$/ } as const;

/**
 * How many bytes a `whsec_` secret's key holds, or `null` when the text is not such a secret
 * written the one canonical way: the prefix, then padded standard base64 with no stray bits.
 * A lenient reader would take several spellings for the same key, so only one is a secret.
 */
export function webhookSecretBytes(secret: string): number | null {
  if (!secret.startsWith(WEBHOOK_SECRET_PREFIX)) {
    return null;
  }
  const text = secret.slice(WEBHOOK_SECRET_PREFIX.length);
  if (!BASE64.test(text)) {
    return null;
  }
  let padding: 0 | 1 | 2 = 0;
  if (text.endsWith('==')) {
    padding = 2;
  } else if (text.endsWith('=')) {
    padding = 1;
  }
  if (padding !== 0 && !ENDS[padding].test(text)) {
    return null;
  }
  return (text.length / 4) * 3 - padding;
}

/** A secret as a sender shows it or as it is generated here; never trimmed or re-spelled. */
export const webhookSecretSchema = z.string().refine((secret) => {
  const bytes = webhookSecretBytes(secret);
  return bytes != null && bytes >= WEBHOOK_SECRET_MIN_BYTES && bytes <= WEBHOOK_SECRET_MAX_BYTES;
});

/**
 * Something whose signed deliveries arrive for one tenant: an install of a provider's app, or
 * a webhook source. No secret is ever part of it. An app's credentials belong to the
 * deployment; a source's secrets are stored with it, write-only.
 */
export interface Connection {
  id: string;
  tenantId?: string;
  provider: ConnectionProvider;
  /** The provider's own id for this install. A webhook source has none and carries its own id. */
  installation: string;
  /** The provider-side account the app is installed on; for a webhook source, itself by name. */
  account: { id: string; name: string };
  /** A webhook source's display name. An install is known by its account instead. */
  name?: string;
  status: ConnectionStatus;
  /** The user who bound the install or added the source. */
  createdBy: string;
  /**
   * The connection's id in the access control list (its database id). Who may use, edit or
   * share it is held there, like an agent's or a prompt's. Absent from an older server.
   */
  resourceId?: string;
  /**
   * What kind of credential it is, where the provider has more than one: `github_token` for a
   * GitHub account's own token. Absent, the provider's one kind (see `connectionKind`).
   */
  kind?: ConnectionKind;
  /**
   * A token connection being removed: its webhooks are being deleted, and then it is gone. It
   * takes no deliveries meanwhile.
   */
  removing?: boolean;
  /**
   * The `IntegrationAccount` id backing a converted `github_token` connection. Absent while the
   * connection still uses its own pasted token directly.
   */
  integration?: string;
}

/**
 * What kind of credential a connection is. An install of the deployment's app (`github_app`,
 * `linear_app`), a webhook source (`webhook`), or a GitHub account's own token whose repository
 * and organization webhooks the deployment creates (`github_token`). `linear_key` is reserved.
 */
export const connectionKinds = [
  'github_app',
  'linear_app',
  'webhook',
  'github_token',
  'linear_key',
] as const;
export type ConnectionKind = (typeof connectionKinds)[number];

/**
 * The kinds a deployment allows when `endpoints.agents.events.connections.kinds` is unset: the
 * ones every deployment had before kinds could be chosen. A token connection is opt-in.
 */
export const DEFAULT_CONNECTION_KINDS: readonly ConnectionKind[] = [
  'github_app',
  'linear_app',
  'webhook',
];

/** The kind of a stored connection: its own where it names one, else its provider's. */
export function connectionKind(connection: Pick<Connection, 'provider' | 'kind'>): ConnectionKind {
  if (connection.kind != null) return connection.kind;
  if (connection.provider === 'github') return 'github_app';
  if (connection.provider === 'linear') return 'linear_app';
  return 'webhook';
}

/** The longest token a token connection takes. */
export const CONNECTION_TOKEN_MAX_LENGTH = 512;

/**
 * Adding a GitHub token connection: the token, which is stored encrypted and never shown again,
 * or one of the caller's GitHub integration accounts (`integration`) whose token it then uses,
 * and an optional display name; the account's login when absent.
 */
export const connectionTokenSchema = z.union([
  z.object({
    token: z.string().trim().min(1).max(CONNECTION_TOKEN_MAX_LENGTH),
    name: connectionNameSchema.optional(),
  }),
  z.object({
    integration: z.string().trim().min(1).max(INTEGRATION_ACCOUNT_ID_MAX_LENGTH),
    name: connectionNameSchema.optional(),
  }),
]);
export type ConnectionTokenRequest = z.infer<typeof connectionTokenSchema>;

/**
 * How one of a token connection's webhooks stands, as the last reconcile left it:
 * - `active`: GitHub holds it with the events its subscriptions need.
 * - `pending`: a subscription needs it and it has not been made yet.
 * - `failed`: GitHub refused to make or change it; `error` says why.
 */
export type ConnectionHookStatus = 'active' | 'pending' | 'failed';

/**
 * Why GitHub refused a token connection's webhook:
 * - `forbidden`: the token may not manage that repository's or organization's webhooks.
 * - `missing`: GitHub has no such repository or organization, or the token cannot see it.
 * - `credential`: GitHub no longer accepts the token.
 * - `limited`: GitHub is rate limiting the token; tried again on a later pass.
 * - `unavailable`: GitHub could not be asked; tried again on a later pass.
 */
export type ConnectionHookError =
  | 'forbidden'
  | 'missing'
  | 'credential'
  | 'limited'
  | 'unavailable';

/** One of a token connection's webhooks: where it is, and how it stands. Never its secret. */
/**
 * What GitHub said a token lacks to manage webhooks, read from its response headers and named
 * for the UI, never GitHub's own text: a fine-grained token's permission (`repository_hooks`,
 * shown as Webhooks; `organization_hooks`, an organization's Webhooks), or a classic token's
 * scope (`admin:repo_hook`, `admin:org_hook`).
 */
export const connectionHookNeeds = [
  'repository_hooks',
  'organization_hooks',
  'admin:repo_hook',
  'admin:org_hook',
] as const;
export type ConnectionHookNeed = (typeof connectionHookNeeds)[number];

/**
 * Where a token connection may not make a webhook a subscription needs, and what its token
 * lacks there when GitHub said: the `detail` of a `subscription_hooks` refusal.
 */
export interface ConnectionHookRefusal {
  target: string;
  need?: ConnectionHookNeed;
}

export interface ConnectionHook {
  /** `owner/name` for a repository's webhook; `owner` alone for an organization's. */
  target: string;
  /** The GitHub events it delivers, as GitHub names them. */
  events: string[];
  status: ConnectionHookStatus;
  error?: ConnectionHookError;
  /** For a `forbidden` one, what the token lacks, where GitHub said. */
  need?: ConnectionHookNeed;
}

/** Who owns a connection and what the caller may do with it, as the setup list shows it. */
export interface ConnectionAccess {
  /** The connection's id in the access control list, for its share dialog. */
  resourceId: string;
  /** The owner, by id and name where the user is known. */
  owner?: { id: string; name?: string };
  /** The caller's permission bits on it (`PermissionBits`). */
  permissions: number;
}

/** A connection as its picker shows it: nothing of the install beyond its account and state. */
export interface ConnectionChoice {
  id: string;
  provider: ConnectionProvider;
  /** Its kind, where the provider has more than one, such as a GitHub token connection. */
  kind?: ConnectionKind;
  /** The provider-side account the app is installed on, by name. */
  account: string;
  status: ConnectionStatus;
  /**
   * What a subscription on this connection may set. Absent from a server that does not say:
   * a client then offers what it offered before, a repository host's settings.
   */
  shape?: SubscriptionShape;
}

export interface ConnectionChoicesResponse {
  connections: ConnectionChoice[];
}

/** Stable codes an admin connection request can fail with; a UI maps each to its own copy. */
export const ConnectionError = {
  invalid: 'CONNECTION_INVALID',
  state: 'CONNECTION_STATE_INVALID',
  code: 'CONNECTION_CODE_INVALID',
  inaccessible: 'CONNECTION_NOT_ACCESSIBLE',
  missing: 'CONNECTION_NOT_FOUND',
  installation: 'CONNECTION_INSTALLATION_NOT_FOUND',
  taken: 'CONNECTION_TAKEN',
  unconfigured: 'CONNECTION_NOT_CONFIGURED',
  refused: 'CONNECTION_APP_REFUSED',
  unavailable: 'CONNECTION_GITHUB_UNAVAILABLE',
  audit: 'CONNECTION_AUDIT_UNAVAILABLE',
  /** The tenant already holds as many webhook sources as the deployment lets it. */
  limit: 'CONNECTION_SOURCE_LIMIT',
  /** A source already holds two secrets: the older one has to be retired first. */
  rotating: 'CONNECTION_SOURCE_ROTATING',
  /** A source holds one secret, which cannot be retired: with none it would verify nothing. */
  single: 'CONNECTION_SOURCE_SINGLE',
  /** The deployment does not allow connections of this kind. */
  kind: 'CONNECTION_KIND_DISABLED',
  /** GitHub does not accept the token, or it cannot read the account it belongs to. */
  token: 'CONNECTION_TOKEN_INVALID',
  /** The integration account is not the caller's, does not serve events, or must be reconnected. */
  integration: 'CONNECTION_INTEGRATION_UNUSABLE',
} as const;
export type ConnectionErrorCode = (typeof ConnectionError)[keyof typeof ConnectionError];

/** A connection as the admin API describes it: everything but the tenant, which is the caller's. */
export type AdminConnection = Omit<Connection, 'tenantId'> & {
  access?: ConnectionAccess;
  operatorSuspended?: boolean;
  /** Address of the provider account's picture, where the provider has one for every account. */
  avatar?: string;
  /** A token connection's webhooks, as the last reconcile left them. */
  hooks?: ConnectionHook[];
};

/** One provider a connection can be made to by installing the deployment's app. */
export interface ConnectionSetup {
  provider: InstallProvider;
  /** Whether events are on and the provider's app settings resolve, so an install can start. */
  configured: boolean;
  /** The webhook URL to register on the provider's app: where its signed deliveries are posted. */
  ingress: string;
  /**
   * The callback URL to register on the provider's app, when the deployment sends it with the
   * install (Linear). Absent where only the app knows it (GitHub): it is then this app's own
   * `/events/connect/<provider>` page.
   */
  callback?: string;
}

export interface AdminConnections {
  connections: AdminConnection[];
  /** The webhook URL to register on the GitHub App: where its signed deliveries are posted. */
  ingress: string;
  /** Whether events are on and the GitHub App's settings resolve, so an install can start. */
  configured: boolean;
  /**
   * Every provider a connection can be made to, in the order the deployment lists them. Absent
   * from a server that predates it: `ingress` and `configured` then describe GitHub alone.
   */
  providers?: ConnectionSetup[];
  /**
   * Whether the caller may add a GitHub token connection: events are on and the deployment
   * allows the `github_token` kind. Absent from a server that predates it.
   */
  tokens?: boolean;
  /**
   * Where a GitHub account connection starts a sign-in with GitHub, when the deployment offers
   * one; pasting a token stays the other way. Absent where sign-in is not offered.
   */
  tokenSignIn?: string;
}

/** Which provider's install to start; GitHub when absent. */
export interface ConnectionInstallRequest {
  provider?: InstallProvider;
}

/**
 * Where to send the admin. `url` installs the app; with "Request user authorization (OAuth)
 * during installation" on, GitHub then returns to the app's Callback URL with a `code` and the
 * installation's id. `authorize` asks the admin to authorize the app alone, for an install made
 * another way; GitHub returns to the Callback URL with a `code`. Both links carry the `state`
 * the bind checks.
 */
export interface ConnectionInstall {
  url: string;
  authorize: string;
}

/**
 * What the app's Callback URL received: the authorization `code` the provider issued for the
 * admin and the `state` the link carried, with GitHub also the installation's id. The code
 * proves which installs the admin can access; Linear names the workspace only once it is
 * redeemed. `provider` is GitHub when absent.
 */
export interface ConnectionBindRequest {
  provider?: InstallProvider;
  installation?: string;
  state: string;
  code: string;
}

export interface ConnectionMarkRequest {
  status: ConnectionStatus;
}

export interface ConnectionRemoved {
  id: string;
  removed: true;
}

/**
 * What the caller may do with event connections and dead letters, from their system grants.
 * It only decides what a client shows: every request is checked again where it is served.
 */
export interface EventSetupAccess {
  /** `read:events`: listing connections and dead letters. */
  read: boolean;
  /** `manage:events`: connecting, suspending, resuming, removing and requeueing. */
  manage: boolean;
  /**
   * The agent events permission: listing the connections and sources shared with the caller,
   * and sharing the ones they own. Absent from an older server.
   */
  use?: boolean;
}

/** A webhook source as its manager sees it. No secret is ever part of it. */
export interface EventSource {
  id: string;
  name: string;
  status: ConnectionStatus;
  /** Where the sender posts its deliveries. */
  url: string;
  /** True while it holds two secrets, so the older one can be retired. */
  rotating: boolean;
  createdBy: string;
  /** Who owns it and what the caller may do with it. Absent from an older server. */
  access?: ConnectionAccess;
}

export interface EventSources {
  sources: EventSource[];
  /** Whether events are on, so a source can be added and take deliveries. */
  configured: boolean;
  /** The most sources the caller's tenant may hold. Absent while events are off. */
  limit?: number;
}

export interface EventSourceCreateRequest {
  name: string;
}

/**
 * A source just added, or given a new secret, and that secret: the one time it is shown.
 * The client keeps it no longer than it is on screen.
 */
export interface EventSourceSecret {
  source: EventSource;
  secret: string;
}

/** What stops running when a connection is removed or suspended. */
export interface ConnectionUsage {
  /** Subscriptions listening to the connection, every owner's. */
  subscriptions: number;
  /** Watches following an item through it that have not ended. */
  watches: number;
}
