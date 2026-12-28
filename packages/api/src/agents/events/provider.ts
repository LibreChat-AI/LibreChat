import type {
  SubscriptionGroupBy,
  AgentEventProvider,
  ConnectionHookError,
  ConnectionHookNeed,
  ConnectionInstall,
  AgentEventType,
  TAgentsEndpoint,
  Subscription,
  Connection,
} from 'librechat-data-provider';
import type {
  HeldCredentials,
  InstallState,
  Connections,
  StoredHook,
  HeldToken,
  Held,
} from '@librechat/data-schemas';
import type { Entry, Limits, Occurrence, Outcome } from './occurrence';
import type { PullRequestFetch } from '~/pulls/shared';

/**
 * A key events are grouped into one conversation by, and how it reads to people. The key is
 * stored as the followed item of the conversation's claim, so it has the shape of an item key,
 * `<provider>:<kind>:<id>`, and never names anything by a name that can change.
 */
export interface Group {
  key: string;
  label: string;
}

/** `endpoints.agents.events` as librechat.yaml holds it; each provider reads its own block. */
export type EventConfig = NonNullable<TAgentsEndpoint['events']>;

/** Where a config's environment variable references are resolved. */
export type Env = Readonly<Record<string, string | undefined>>;

/** One HTTP delivery as it arrived. Transport types stay with the caller. */
export interface Inbound {
  /**
   * The body's bytes exactly as received. A signature is checked over these, so a parsed and
   * re-serialized copy never verifies.
   */
  body: Uint8Array;
  /** Header names in lower case, as Node delivers them. A repeated header arrives as a list. */
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /**
   * What followed the provider's name in the path the delivery was posted to, when the route
   * carries anything there. A provider that keeps a secret per connection names the connection
   * by it; it is how the delivery was addressed, never something its body says.
   */
  address?: string;
}

/**
 * A delivery whose signature passed. Only a provider's `verify` makes one, and its `parse`
 * accepts nothing else, so a body cannot be read before it is verified.
 */
export interface Verified {
  provider: AgentEventProvider;
  /**
   * SHA-256 of the signed body, in hex: the delivery's identity. The signature covers the
   * body and nothing else, so this is the one value a sender cannot change without the
   * secret. A provider's own redelivery resends the same body and so has the same digest,
   * and so does a captured delivery posted again under a new delivery id.
   */
  digest: string;
  /**
   * The delivery's identity where the provider signs one of its own, such as a message id the
   * signature covers. It then stands in for the digest wherever a delivery is told from
   * another, so a resend the provider signs again at a later time is still the same delivery.
   */
  key?: string;
  /**
   * The provider's id for the delivery, from a header the signature does not cover. A label
   * for finding the delivery in the provider's own records; never an identity.
   */
  delivery?: string;
  /**
   * The provider's name for the event, from a header the signature does not cover. `parse`
   * reads the body as that event, and a body of another event does not read as it.
   */
  event?: string;
}

/**
 * Why a delivery is not trusted: no signature, one that does not read, or the wrong one. A
 * provider that signs a time also refuses a right signature that names no time (`undated`),
 * one made too long ago (`stale`) or one dated too far ahead (`early`), and one whose header
 * lists only schemes it does not check says `version`. Every reason is answered the same way;
 * it is for tests and the provider.
 */
export type Rejected =
  | 'missing'
  | 'malformed'
  | 'mismatch'
  | 'version'
  | 'undated'
  | 'stale'
  | 'early';

export type Verdict =
  | { ok: true; value: Verified }
  | { ok: false; error: { code: 'signature'; reason: Rejected } };

/**
 * A verified delivery saying the provider changed an install of the deployment's app: removed,
 * held (suspended), released, or re-granted. It names the install only, not what to do: a
 * delivery can arrive late or twice, so the caller asks the provider for the install's state
 * now and applies that, whatever order deliveries come in.
 */
export interface Lifecycle {
  installation: string;
}

/**
 * Why a provider could not be asked at all:
 * - `key`: the deployment's credential for it does not load, or signing with it failed.
 * - `network`: the request did not complete.
 * - `timeout`: the request outlasted its limit.
 * - `upstream`: the provider answered with a server error, a status nothing expects, or a
 *   reply that does not read; `status` is its HTTP status.
 */
export type Outage = 'key' | 'network' | 'timeout' | 'upstream';

/**
 * An outage, thrown so the request or job that asked sees it. A provider's own error extends
 * it, so a caller tells an outage from a defect without knowing the provider. Its message is
 * the provider's to choose and carries no token, key, address or reply.
 */
/** Ends a reconcile pass whose guard said it may no longer change anything at the provider. */
export class ReconcileStopped extends Error {
  constructor() {
    super('The reconcile pass may no longer make changes');
    this.name = 'ReconcileStopped';
  }
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code: Outage,
    /** The provider's HTTP status, for `upstream`. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/**
 * A provider's refusal, as the provider said it. None is an answer, so a caller deciding
 * whether to act treats every one as a refusal and does not remember it as a "no".
 * - `credential`: the provider rejected the deployment's identity or a fresh token of it.
 * - `missing`: the provider has no such install of this deployment's app, or the id is not one.
 * - `forbidden`: the install exists but may not ask, such as a suspended one.
 * - `limited`: the provider is rate limiting; `retryAfterMs` is how long it asked callers to wait.
 * - `code`: the provider does not accept a user's authorization code: wrong, used or expired.
 *
 * Anything else is an outage, which a provider's client throws.
 */
export type Refusal = 'credential' | 'missing' | 'forbidden' | 'limited' | 'code';

export type Reply<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: Refusal; retryAfterMs?: number } };

/**
 * What a provider said about one actor: it may start a run that asks for write access
 * (`write`), it may not (`none`), or nothing could be learned (`unknown`), such as when the
 * provider limited the deployment or was down. Only `write` lets an event through.
 */
export type Answer = 'write' | 'none' | 'unknown';

/**
 * A provider's actor rule: whether `actor` may write to `scope`, asked through one install.
 * For GitHub the scope is a repository's `owner/name` and the actor an account's login. An
 * outage is answered `unknown`, never thrown: one event is refused and the next asks again.
 */
export type Actors = (
  installation: number | string,
  scope: string,
  actor: string,
) => Promise<Answer>;

/** An item a conversation can follow, as found through an install. */
export interface Followed {
  /** The item's stored key, as `itemKey` writes it. */
  item: string;
  /** The item as the provider spells it now. */
  label: string;
  /** The item's page, when the provider names one that is safe to show. */
  url?: string;
}

/** An item as the holder of a token sees it at the provider. */
export interface Seen {
  /** What kind of item it is, as its stored key names it, such as `pr` or `issue`. */
  kind: string;
  /** The item the one way it is shown and matched, as the provider spells it now. */
  reference: string;
}

/** What of a provider a conversation can follow, in words a model reads. */
export interface Follows {
  /** How an item is named to `followable`. */
  named: string;
  /** Each kind of item as `Seen` names it, with the events about one and what each reports. */
  kinds: Readonly<
    Record<string, { name: string; events: Readonly<Partial<Record<AgentEventType, string>>> }>
  >;
}

/** An item to look at: named as `reference` reads one, or by its stored key. */
export type Sought = { reference: string } | { item: string };

/** Following a provider's items from a conversation. */
export interface Watching {
  /**
   * Finds what `reference` names through one install, where `reference` is what the
   * provider's own `reference` read. `missing` unless that install would receive the item's
   * events (being able to read it is not enough), which includes it not existing. Throws a
   * `ProviderError` when the provider cannot be asked. `kind` is what `see` said the item is;
   * without one it is taken to be a pull request.
   */
  find(
    installation: string,
    reference: string,
    kind?: string,
    preview?: boolean,
  ): Promise<Reply<Followed>>;
}

/** One attempt a provider made at delivering an event to the deployment's webhook. */
export interface Attempt {
  /**
   * The attempt's own id, by which the provider is asked to make another, as its decimal digits:
   * GitHub's exceed `Number.MAX_SAFE_INTEGER`, so a number would name a different attempt.
   */
  id: string;
  /** The event's id, which every attempt at delivering it shares. */
  guid: string;
  /** When the attempt was made, in Unix milliseconds. */
  at: number;
  /** The HTTP status the webhook answered with; 0 when the provider reports none. */
  status: number;
  /** True for an attempt somebody asked for, false for the provider's own first one. */
  again: boolean;
}

/** One page of attempts and the cursor the next page starts at, `null` after the last. */
export interface Attempts {
  items: Attempt[];
  next: string | null;
}

/** Asking a provider to send again what the webhook failed to take. */
export interface Redelivery {
  /** One page of the attempts the provider made at the webhook, newest first. */
  deliveries(cursor?: string): Promise<Reply<Attempts>>;
  /** Asks for attempt `id` again; `false` when the provider will not, as for one it no longer keeps. */
  redeliver(id: string): Promise<Reply<boolean>>;
}

/** What a setup's callback handed back, once it reads. Opaque outside the provider. */
export interface Callback {
  /**
   * The install the callback names, as it is stored on a connection. Absent where the provider
   * names it only once the callback's code is redeemed, as Linear names its workspace.
   */
  installation?: string;
}

/** An install a caller proved they may bind, as the provider reports it now. */
export interface Claim {
  installation: string;
  /** The account the app is installed on: the provider's id for it and its name. */
  account: { id: string; name: string };
  /** True while the provider holds the install suspended. */
  suspended: boolean;
  /**
   * The install's tokens, for a provider whose installs act as an app with tokens of their own
   * (Linear). They are saved with the connection in the same write. Never logged or returned.
   */
  credentials?: HeldCredentials;
}

/**
 * Connecting by installing the deployment's app: an admin follows a link, approves the app at
 * the provider, and is sent back with proof. The provider supplies its half as one unit: the
 * links, how the callback reads (`Provider.callback`, which needs no configuration), and the
 * proofs that the caller can access the install and that the install is this app's. That the
 * state names this admin and tenant is the deployment's own proof and stays with the caller.
 */
export interface Install {
  kind: 'install';
  /**
   * The address the provider returns the admin to, when the deployment sends it with the link
   * and the provider requires it registered on the app (Linear). Absent when only the app's
   * own registration names it (GitHub).
   */
  callback?: string;
  /** The links an install starts from, each carrying `state` back to the callback. */
  start(state: string): Promise<Reply<ConnectionInstall>>;
  /**
   * Proves the callback's install to the caller: `inaccessible` when the provider says the
   * caller's account cannot access it. Throws when the provider cannot be asked.
   */
  claim(callback: Callback): Promise<Reply<Claim> | { ok: false; error: { code: 'inaccessible' } }>;
}

/**
 * Connecting by creating a source: the deployment makes a connection with an address of its
 * own and a secret the sender signs with, shown to the person creating it once and never again.
 */
export interface Sourced {
  kind: 'source';
  /** A new random secret, in the form the provider's deliveries are signed with. */
  mint(): string;
  /** The most sources one tenant may hold. */
  limit: number;
}

/**
 * How a connection to a provider comes to exist: by installing the deployment's app, or by
 * creating a source with its own address and secret.
 */
export type Setup = Install | Sourced;

/** How one delivery is checked, found from how it was addressed and before its body is read. */
export interface Admission {
  /**
   * The secrets a signature may have been made with: one, or the old and the new while one is
   * being replaced. Never logged or returned.
   */
  secrets: readonly string[];
  /**
   * The connection the delivery was posted to, for a provider whose address names it. Absent
   * for one whose app every tenant shares: the verified body then names the install.
   */
  connection?: Connection;
}

/**
 * Where installs that act as an app keep their tokens: read one install's, save a renewal only
 * for the one who spent the refresh token, and list those lapsing soon. Every read here is for
 * a trusted caller and in system scope.
 */
export type Credentials = Pick<
  Connections,
  'credentials' | 'renew' | 'lapsing' | 'defer' | 'recovering'
>;

/** What one pass asks a provider to renew. */
export interface Renewing {
  /** Installs whose access lapses before this time. */
  before: Date;
  /** How long passes are apart, which a failed renewal's next try is timed by. */
  intervalMs: number;
  /** Most installs renewed in this pass, soonest to lapse first. */
  limit: number;
  /**
   * Whether this replica still leads, asked before each install's refresh token is spent, so
   * a replica that lost the lead during a pass spends no more.
   */
  leads: () => Promise<boolean>;
}

/** What one pass of renewing a provider's tokens did. */
export interface Renewal {
  /** Installs whose tokens were renewed and saved. */
  renewed: number;
  /** Installs whose renewal was refused or failed; each is tried again on a later pass. */
  failed: number;
}

/**
 * Where a run's answer is posted back: the item its event was about, by the provider's own
 * stored key (`itemKey`), and the comment thread under it when the event was in one.
 */
export interface ReplyTarget {
  item: string;
  thread?: string;
}

/**
 * Why a reply was not posted. `forbidden`: the install may not write there, such as a GitHub
 * App without write access to issues and pull requests. `missing`: the item is gone or the
 * install no longer holds it. `limited`: the provider asked to wait. `credential`: the install
 * holds no token that works. `invalid`: the target does not read as the provider's.
 * `unavailable`: the provider could not be asked.
 */
export type ReplyFailure =
  | 'forbidden'
  | 'missing'
  | 'limited'
  | 'credential'
  | 'invalid'
  | 'unavailable';

export type ReplyResult = { ok: true } | { ok: false; code: ReplyFailure };

/**
 * Posting what a run said back where its event came from, in the install's name. A provider
 * that lets the caller name what it creates is handed `key`, the run's own stable id, so a
 * post repeated after a lost answer names the same thing; one that does not is posted at most
 * once by the caller's claim. Never throws: an outage is `unavailable`.
 */
export interface Replying {
  /**
   * Posts `body`. `kind` is `answer` for what a run that succeeded said, `error` for the word
   * that it did not, which only a target that waits on an answer is sent (see `awaits`).
   */
  post(
    connection: Pick<Connection, 'id' | 'provider' | 'installation' | 'tenantId'>,
    target: ReplyTarget,
    body: string,
    key: string,
    kind: 'answer' | 'error',
  ): Promise<ReplyResult>;
  /**
   * Shows the item that an agent took the event up, for one that expects a sign within
   * seconds of being raised, such as a new Linear agent session. Called once the event was
   * queued for a run; `key` is the delivery's own id. Never throws.
   */
  acknowledge?(installation: string, occurrence: Occurrence, key: string): Promise<void>;
}

/**
 * Where connections that are someone's own token keep it, and what their webhooks must deliver.
 * Every read here is for a trusted caller and in system scope.
 */
export interface TokenStore {
  /** A token connection with its token, secret, webhooks and wanted revision; `null` when gone. */
  held(
    id: string,
    host?: string,
    /** A read-only follow check only needs a credential for a repository covered by the hooks. */
    preview?: (hooks: StoredHook[]) => boolean,
  ): Promise<HeldToken | null>;
  canChangeHooks?(id: string, creating?: string): Promise<boolean>;
  /**
   * Saves a token connection's webhooks as a pass left them, and marks `revision` applied when it
   * is still the one wanted: `false` when a change arrived meanwhile, for the next pass.
   */
  settle(id: string, hooks: StoredHook[], revision: number): Promise<boolean>;
  /** Token connections behind what is wanted, or being removed, at most `limit`. */
  pending(limit: number, refreshMs?: number, graceMs?: number): Promise<string[]>;
  /** Keeps a withdrawn connection as a tombstone after its known webhooks are deleted. */
  tombstone(id: string): Promise<void>;
  /** What the enabled subscriptions on a connection listen for, where, and whether they watch. */
  wanted(
    connection: Connection,
  ): Promise<Array<Pick<Subscription, 'events' | 'filters' | 'watch'>>>;
  /**
   * The labels of the watches on a connection that have not ended, such as `owner/repo#123`:
   * their repositories keep their webhooks whatever the filters say now.
   */
  watched(connection: Connection): Promise<string[]>;
  /** Where a token connection's webhooks post: its own address at the receiver. */
  ingress(id: string): string;
  /**
   * Removes a connection with its access entries, once its webhooks are gone. `left` is how many
   * may stay at the provider, when nothing can be asked there.
   */
  finish(connection: Connection, left?: number): Promise<void>;
}

/** How a token connection's check ended: see `TokenHooks.check`. */
export type HookCheck =
  | 'private_access'
  | 'ok'
  | 'gone'
  | 'unavailable'
  | {
      code: Exclude<ConnectionHookError, 'unavailable'>;
      target: string;
      need?: ConnectionHookNeed;
    };

/**
 * What a provider whose connections can be someone's own token offers for them: who a token
 * belongs to, whether it may manage the webhooks a subscription needs, and bringing one
 * connection's webhooks in line with its subscriptions now.
 */
export interface TokenHooks {
  /** The account a token belongs to; a refusal when the provider does not accept it. */
  account(token: string): Promise<Reply<{ id: string; name: string }>>;
  /**
   * Where a subscription's filters need webhooks, as `check` takes them: none when they name
   * nothing a webhook can be made on.
   */
  targets(filters: Subscription['filters'] | undefined): string[];
  /**
   * Whether the connection's token may manage the webhooks of every target, a repository as
   * `owner/name` or an organization as `owner`: `ok`; `gone` when no such token connection is
   * held; `unavailable` when the provider could not be asked; or the first target refused, with
   * what the token lacks there where the provider said.
   */
  check(connection: string, targets: readonly string[], writers?: boolean): Promise<HookCheck>;
  /**
   * Brings one connection's webhooks in line with what is wanted now, or removes a connection
   * being removed. Direct disconnects and the leader both honor the persisted removal time plus graceMs. `guard` is
   * asked before each change at the provider; once it answers `false` (leadership lost, or the
   * job stopping) the pass ends there with `ReconcileStopped`, recording nothing.
   */
  reconcile(
    connection: string,
    guard?: () => Promise<boolean>,
    graceMs?: number,
    confirmRemoval?: boolean,
  ): Promise<boolean>;
}

/** What a provider's own client is built with. */
export interface SourceDeps {
  /** The deployment's HTTP client, so proxying and instrumentation are the caller's choice. */
  fetch: PullRequestFetch;
  /**
   * Where installs keep their tokens, for a provider whose installs act as an app. Absent, such
   * a provider can verify and read deliveries but ask nothing in an install's name.
   */
  credentials?: Credentials;
  /** Unix time in milliseconds; the system clock when omitted. */
  now?: () => number;
  /** How a provider waits before asking again within one call; a timer when omitted. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The connection an address names and the secrets a delivery to it may be signed with, in
   * the clear, whichever tenant holds it; `null` when nothing is known by that id. For a
   * provider that keeps a secret per connection, and only for the holder that receives
   * deliveries: absent, such a provider admits nothing.
   */
  secrets?: (id: string) => Promise<Held | null>;
  /**
   * Where connections that are someone's own token keep it. Absent, such connections admit and
   * read deliveries but nothing is asked in their name and their webhooks are not kept.
   */
  tokens?: TokenStore;
}

/**
 * A provider as one deployment has it configured: what can be asked of it with the settings
 * that resolved. Only `admit` is required. A provider leaves out what it has no notion of: one
 * with no app has no `install` or `setup`, and one with nobody to check has no `actors`.
 */
export interface Source {
  /**
   * The secrets to check a delivery against, read from how it was addressed alone. `null`
   * when nothing is known by that address, which is answered as a signature that does not hold.
   */
  admit(inbound: Inbound): Admission | null | Promise<Admission | null>;
  /**
   * Checks a delivery with what this deployment configured and what its address admitted, such
   * as a clock tolerance and the connection it was posted to. Absent, the provider's own
   * `verify` is tried with each admitted secret. Like `verify`, a rejection is returned.
   */
  verify?(inbound: Inbound, admission: Admission): Verdict;
  /**
   * The largest body this source takes, in bytes, where it is smaller than the deployment's
   * bound for every provider. A longer one is refused before anything else is read.
   */
  maxBodyBytes?: number;
  /**
   * The state of an install as the provider reports it now; `removed` when the provider has
   * none by that id. Any other refusal, or an outage, is thrown.
   */
  install?(installation: string): Promise<InstallState>;
  /** The actor rule. Absent, a subscription that asks for write access starts nothing. */
  actors?: Actors;
  watch?: Watching;
  /**
   * An item as the account whose `token` this is sees it, whatever installs the source can
   * reach. `missing` or `forbidden` when that account may not read it, and `credential` when
   * the provider no longer takes the token. Throws a `ProviderError` when the provider cannot
   * be asked. Absent where the provider cannot be asked as a person.
   */
  see?(token: string, target: Sought): Promise<Reply<Seen>>;
  redelivery?: Redelivery;
  /**
   * Whether an event is the deployment's own app acting in the install, such as an agent's
   * reply coming back as a comment. Such an event wakes no agent, or an agent would answer
   * itself without end. Absent, no event is. Throws a `ProviderError` when the provider cannot
   * tell, so the delivery fails and is delivered again rather than risk a reply to itself.
   */
  own?(installation: string, occurrence: Occurrence): Promise<boolean>;
  /**
   * Renews the tokens of the installs whose access lapses before `before`, at most `limit`, and
   * keeps up what else a connection holds at the provider, such as the webhooks a token
   * connection's subscriptions need. Called by one replica at a time, so a refresh token is
   * spent once. A refusal or an outage counts as `failed` and is not thrown.
   */
  renew?(renewing: Renewing): Promise<Renewal>;
  /**
   * The soonest stored time an install must be tried again sooner than the next pass would
   * come, such as one recovering a renewal whose answer was lost; `null` when none must.
   * Read from storage, so a restarted process or a replica that comes to lead keeps it.
   */
  due?(): Promise<Date | null>;
  /** Absent while a connection cannot be made, such as before the app's OAuth client is set. */
  setup?: Setup;
  /** Absent for a provider with nowhere to post an answer, or before it can ask in an install's name. */
  reply?: Replying;
  /**
   * Connections that are someone's own token, where the provider has them and the source was
   * opened with where they are kept.
   */
  tokens?: TokenHooks;
}

/**
 * An outside service that signs and posts events, as the code knows it before any deployment
 * configures it. `S` is its block of the events config, resolved.
 *
 * The order on a delivery is fixed: the secrets by how it was addressed, `verify`, then
 * `parse` or `lifecycle`, and only then may the caller look up anything the body names, such
 * as the connection for its install.
 */
export interface Provider<S = unknown> {
  name: AgentEventProvider;
  /** The provider's name as people write it, for log lines and for the text a turn opens with. */
  title: string;
  /** The status an accepted delivery is answered with, where the provider wants one; else 202. */
  accepted?: number;
  /**
   * Whether a provider with installs also takes deliveries at one connection's own address, as
   * GitHub does for a token connection's webhooks. Its source's `admit` decides what an address
   * names; without this, an addressed delivery to a provider with installs names nothing.
   */
  addressed?: boolean;
  /** The provider's events an agent can be subscribed to, by stored id. */
  entries: Readonly<Partial<Record<AgentEventType, Entry>>>;
  /** What a conversation can follow of it with the `subscribe` tool; absent, nothing. */
  follows?: Follows;
  /** Its events that report on no one's action, so no actor rule applies to them. */
  actorless?: readonly AgentEventType[];
  /**
   * Its events about no item a conversation can follow, such as a webhook delivery: each is
   * its own turn, never gathered by a window and never continued by a watch.
   */
  itemless?: readonly AgentEventType[];
  /**
   * What the actor rule is asked about for an event: the scope and the actor as the provider's
   * `Actors` takes them, or `null` when the event names nothing that can be asked. Absent, the
   * event's repository by name and its actor's login are asked about, as GitHub's are.
   */
  subject?(occurrence: Occurrence): { scope: string; actor: string } | null;
  /**
   * The key an event is grouped into one conversation by, for a grouping only the provider can
   * name, such as `repository`: a repository for a repository host, a team for an issue
   * tracker. `null` when the event names none, or the provider has no such key: it then starts
   * a conversation of its own. `item`, `event` and `single` are the same for every provider and
   * never asked of it; see `groupOf`. A later `custom` grouping derives its key here as well.
   */
  group?(occurrence: Occurrence, by: SubscriptionGroupBy): Group | null;
  /**
   * Whether the item waits on an answer whatever its subscription chose, such as a Linear
   * agent session, which shows as unanswered until the agent responds. Absent, none does.
   */
  awaits?(target: ReplyTarget): boolean;
  /** Event types for an item whose turns can be stopped by the provider. */
  stopEvents?(item: string): readonly string[] | undefined;
  /** Fixed model-facing description of a reply destination, absent for an invalid target. */
  replyDestination?(target: ReplyTarget): string | undefined;
  /**
   * How the provider's installs are named. Absent for a provider with none, whose connection
   * is found by the delivery's address.
   */
  installs?: {
    /** The install a verified delivery came through, or `null` when its events do not agree. */
    of(occurrences: readonly Occurrence[]): string | null;
    /** A connection's stored install id as the provider's calls take it; `null` if it is not one. */
    read(stored: string): number | string | null;
  };
  /**
   * Checks the signature over the raw bytes, before anything is parsed, and the time the
   * delivery was sent where the provider signs one, against the system clock and the
   * provider's own tolerance. A deployment's tolerance, clock and connection are applied by
   * `Source.verify`, which a provider that signs a time offers. A rejection is an expected
   * outcome and is returned; a missing secret is the caller's error and throws. Neither a
   * result nor an error carries the secret.
   */
  verify(inbound: Inbound, secret: string): Verdict;
  /**
   * Reads a parsed body as the event the provider named. It never throws for what the body
   * contains. The caller must have verified the delivery first.
   */
  read(event: string, body: unknown, limits?: Limits): Outcome;
  /**
   * Reads a verified delivery into the catalog's events. It never throws for what the body
   * contains, and throws only when handed something `verify` did not return.
   */
  parse(verified: Verified, limits?: Limits): Outcome;
  /**
   * The install a verified delivery reports a change to, or `null` when it is not about the
   * install itself (every catalog event). Like `parse`, it never throws for what the body
   * contains. Absent for a provider with no installs.
   */
  lifecycle?(verified: Verified): Lifecycle | null;
  /**
   * What the provider hands back to its setup's callback, as a request body carries it: for
   * an app install, the install and the proof that came with it. `null` when it does not
   * read. It needs no configuration, so a body is judged before anything else is. Absent for
   * a provider whose connections are not made by a callback.
   */
  callback?(body: Readonly<Record<string, unknown>>): Callback | null;
  /**
   * Reads what a person or an agent wrote as one of the provider's items that a conversation
   * can follow, and writes it the one way the item is shown and matched, such as
   * `owner/name#123`; `null` when it is not one. `settings` is `null` while the provider is
   * not configured. Absent when nothing of the provider's is followed.
   */
  reference?(input: string, settings: S | null): string | null;
  /**
   * As `reference`, for every kind of item the `subscribe` tool can follow, which may be more
   * than `watch` takes: for GitHub, issues as well. Absent when the tool follows none.
   */
  followable?(input: string, settings: S | null): string | null;
  /**
   * Its block of the events config resolved against the environment: `null` when the block is
   * absent or a reference in it does not resolve. Holds credentials; never logged or returned.
   */
  settings(config: Partial<EventConfig>, env: Env): S | null;
  /** What tells one resolved configuration from another: a source is rebuilt when it changes. */
  key(settings: S): string;
  /** The provider as a deployment with these settings can ask it. Builds clients; asks nothing. */
  open(settings: S, deps: SourceDeps): Source;
}
