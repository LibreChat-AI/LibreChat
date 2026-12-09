import type { PullRequestFetch } from '~/pulls/shared';
import { isRecord } from '~/pulls/shared';
import { isUuid } from './item';

/** What the operator registered: the Linear OAuth application. Holds a credential. */
export interface AppConfig {
  /** The application's client id. */
  id: string;
  /** The application's client secret. */
  secret: string;
  /**
   * Where Linear returns the person who authorized the application. It must be one of the
   * callback URLs registered on the application, and the same value is sent again when the
   * authorization code is exchanged. Absent where nothing connects a workspace; `authorize` and
   * `redeem` then throw, while everything asked with a stored token works.
   */
  redirect?: string;
  /** Longest one request to Linear may take, in milliseconds. */
  timeoutMs: number;
  /**
   * Workspaces with a pause held at once, 10,000 when omitted. An entry is a few dozen bytes;
   * past the bound the oldest is dropped, which costs one refused request if that workspace is
   * still limited.
   */
  capacity?: number;
}

/**
 * Where a workspace's access token comes from. The token pair lives encrypted on the
 * connection and is refreshed by one replica, so this client only ever reads the current
 * access token and never refreshes one by itself: a refresh token works once, and two
 * processes spending it would leave the workspace without credentials.
 */
export interface Tokens {
  /** The workspace's current access token, or `null` when its connection holds none. */
  get(workspace: string): Promise<string | null>;
}

/** A reply uses the run's binding, not the workspace's current installation. */
type Workspace = string | { id: string; access: () => Promise<string | null> };

export interface AppDeps {
  /** The deployment's HTTP client, so proxying and instrumentation are the caller's choice. */
  fetch: PullRequestFetch;
  tokens: Tokens;
  /** Unix time in milliseconds; the system clock when omitted. */
  now?: () => number;
}

/**
 * Why Linear would not do what was asked, as Linear said it. None is an outage.
 * - `credential`: no token is held for the workspace, or Linear rejected the token or the
 *   application's client secret.
 * - `forbidden`: the app is installed but may not do this, such as reaching a team it was not
 *   given, or a feature the workspace's plan lacks.
 * - `limited`: Linear is rate limiting the app user; `retryAfterMs` is how long to wait.
 * - `invalid`: Linear refused the request itself: an entity that does not exist or is
 *   archived, or an activity it does not accept.
 * - `code`: Linear does not accept the authorization code: it is wrong, used or expired, or
 *   the callback address does not match.
 * - `revoked`: Linear does not accept the refresh token: it expired, was replaced, or the
 *   workspace revoked the application. Authorization has to be completed again.
 *
 * Everything else is an outage and is thrown as a `LinearError`.
 */
export type AppFailure = 'credential' | 'forbidden' | 'limited' | 'invalid' | 'code' | 'revoked';

/**
 * Why Linear could not be asked at all:
 * - `network`: the request did not complete.
 * - `timeout`: the request outlasted `timeoutMs`.
 * - `upstream`: Linear answered with a server error, a status nothing here expects, or a reply
 *   that does not read; `status` is its HTTP status.
 */
export type LinearErrorCode = 'network' | 'timeout' | 'upstream';

/**
 * An outage, thrown so the request or job that asked sees it. Its message is the code and
 * nothing else: no token, secret, address or reply, and no cause is attached.
 */
export class LinearError extends Error {
  constructor(
    readonly code: LinearErrorCode,
    /** Linear's HTTP status, for `upstream`. */
    readonly status?: number,
  ) {
    super(`Linear app request failed: ${code}`);
    this.name = 'LinearError';
  }
}

export type Reply<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: AppFailure; retryAfterMs?: number } };

/**
 * An access and refresh token pair as Linear issued it. Both are credentials and are saved
 * together: a refresh replaces both, and the old refresh token stops working.
 */
export interface Credentials {
  access: string;
  refresh: string;
  /** When the access token stops working, Unix milliseconds, from Linear's `expires_in`. */
  expiresAt: number;
  /** The scopes Linear granted. */
  scopes: string[];
}

/** The app as one workspace knows it, read with that workspace's access token. */
export interface Identity {
  /** Linear's organization id: the install a connection is bound to. */
  workspace: string;
  /** The workspace's name, for display. */
  name: string;
  /** The app's own user in this workspace; each workspace has a different one. */
  user: string;
}

/** A user as the membership question needs them. */
export interface Member {
  /** True for an active account that is neither a guest nor another application's user. */
  member: boolean;
  active: boolean;
  guest: boolean;
  /** True for an application's user, such as another agent. */
  app: boolean;
}

export interface Session {
  id: string;
  /** `pending`, `active`, `awaitingInput`, `complete`, `error`, `stale` or `stopping`. */
  status: string;
  /** The app user the session belongs to. */
  app: string;
  /** The issue the session is attached to, when it is attached to one. */
  issue?: string;
}

/**
 * What an agent says into a session. Linear shows a `thought` or an `action` as progress, a
 * `response` as the answer, an `error` as a failure and an `elicitation` as a question that
 * waits for the person. Every body is Markdown.
 */
export type Content =
  | { type: 'thought'; body: string }
  | { type: 'action'; action: string; parameter: string; result?: string }
  | { type: 'response'; body: string }
  | { type: 'error'; body: string }
  | { type: 'elicitation'; body: string };

export interface Activity {
  /** The session's UUID. */
  session: string;
  content: Content;
  /**
   * Shown until the next activity replaces it. Linear accepts it on a `thought` or an `action`
   * only, so it is a caller's error on anything else.
   */
  ephemeral?: boolean;
  /**
   * The activity's own UUID, chosen by the caller, so the same activity sent again after a
   * lost answer names the same one. Linear generates one when omitted.
   */
  id?: string;
}

/** A page a person can open from the session in Linear, such as the conversation. */
export interface ExternalUrl {
  label: string;
  url: string;
}

export interface LinearApp {
  /**
   * The address a workspace admin is sent to, to install the application as itself
   * (`actor=app`). `state` comes back on the callback and is the caller's proof of who started
   * the install; one that is not a plain token throws.
   */
  authorize(state: string): string;
  /**
   * Exchanges the authorization code a callback carried for the workspace's token pair.
   * Rejects with a `LinearError` when Linear cannot be asked.
   */
  redeem(code: string): Promise<Reply<Credentials>>;
  /**
   * Exchanges a refresh token for a new pair. Linear replaces both tokens, and for thirty
   * minutes answers the same refresh token again with the same replacement, so a refresh
   * whose answer was lost, which rejects with a `LinearError`, is made again with the SAME
   * token. Only one process may refresh a workspace's credentials.
   */
  refresh(token: string): Promise<Reply<Credentials>>;
  /** Which workspace an access token belongs to and who the app is there. */
  identify(access: string): Promise<Reply<Identity>>;
  /** Whether a user is a full member of the workspace. */
  member(workspace: string, user: string): Promise<Reply<Member>>;
  /** One agent session as Linear holds it now. */
  session(workspace: string, id: string): Promise<Reply<Session>>;
  /** Says something into a session; the value is the activity's id. */
  say(workspace: Workspace, activity: Activity): Promise<Reply<string>>;
  /**
   * Adds pages to a session's "open" links. Setting one also tells Linear the agent has
   * answered, which a new session needs within ten seconds.
   */
  link(workspace: string, session: string, urls: ExternalUrl[]): Promise<Reply<true>>;
  /**
   * Posts a Markdown comment on an issue as the app; the value is the comment's id. `id` is the
   * comment's own UUID, chosen by the caller, so a comment sent again after a lost answer names
   * the same one and Linear refuses the copy.
   */
  comment(
    workspace: Workspace,
    input: { issue: string; body: string; id?: string },
  ): Promise<Reply<string>>;
}

const AUTHORIZE = 'https://linear.app/oauth/authorize';
const TOKEN = 'https://api.linear.app/oauth/token';
const GRAPHQL = 'https://api.linear.app/graphql';
/**
 * What an agent needs: read and write as the app, and to be assigned and mentioned. `admin`
 * cannot be asked for by an app actor.
 */
export const LINEAR_EVENT_SCOPES = ['read', 'write', 'app:assignable', 'app:mentionable'];
/** Linear asks for at least this when it limits without naming a wait. */
const LIMIT_WAIT_MS = 60_000;
/** Linear's limits are hourly, so a longer wait is a header that did not read. */
const MAX_WAIT_MS = 3_600_000;
/** Workspaces with a pause held at once, when the caller sets no bound. */
export const CAPACITY = 10_000;
/** A state as this deployment signs them: a compact token, never free text. */
const STATE = /^[A-Za-z0-9._~-]{1,2048}$/;
/** An authorization code or a token as Linear issues them. */
const OPAQUE = /^[A-Za-z0-9._~-]{1,512}$/;
const WORD = /^[A-Za-z]{1,32}$/;
/** The token endpoint's refusals of what was presented, as opposed to who is asking. */
const GRANT_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_grant',
  'invalid_request',
  'redirect_uri_mismatch',
]);
const CLIENT_REFUSALS: ReadonlySet<string> = new Set(['invalid_client', 'unauthorized_client']);

const SAY = `mutation Say($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success agentActivity { id } }
}`;
const LINK = `mutation Link($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) { success }
}`;
const COMMENT = `mutation Comment($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id } }
}`;
const SESSION = `query Session($id: String!) {
  agentSession(id: $id) { id status appUser { id } issue { id } }
}`;
const MEMBER = `query Member($id: String!) {
  user(id: $id) { id active guest app }
}`;
const IDENTIFY = `query Identify {
  viewer { id app organization { id name } }
}`;

type Failure = Extract<Reply<never>, { ok: false }>;
type Data = Record<string, unknown>;

function fail(code: AppFailure, retryAfterMs?: number): Failure {
  return { ok: false, error: { code, ...(retryAfterMs != null && { retryAfterMs }) } };
}

/**
 * What kind of refusal a GraphQL error is, from the `type` Linear's own SDK reads off its
 * `extensions`, or the documented `RATELIMITED` code. `null` for a kind that is not a refusal
 * of this request, such as an internal error.
 */
function refusal(error: unknown): AppFailure | null {
  const extensions = isRecord(error) && isRecord(error.extensions) ? error.extensions : {};
  const type = typeof extensions.type === 'string' ? extensions.type.toLowerCase() : '';
  if (type === 'ratelimited' || extensions.code === 'RATELIMITED') {
    return 'limited';
  }
  if (type === 'authentication error') {
    return 'credential';
  }
  if (type === 'forbidden' || type === 'feature not accessible') {
    return 'forbidden';
  }
  if (type === 'invalid input' || type === 'user error') {
    return 'invalid';
  }
  return null;
}

/**
 * Asks Linear questions and speaks in sessions as the operator's application. Only decisions,
 * ids and codes leave this module, never Linear's reply, an exception's text, or a token other
 * than the pair `redeem` and `refresh` exist to return.
 */
export function createLinearApp(config: AppConfig, deps: AppDeps): LinearApp {
  const now = deps.now ?? Date.now;
  const capacity = config.capacity ?? CAPACITY;
  const cooldowns = new Map<string, number>();

  async function send(url: string, init: RequestInit): Promise<Response> {
    const signal = AbortSignal.timeout(config.timeoutMs);
    try {
      return await deps.fetch(url, {
        ...init,
        headers: { ...init.headers, 'User-Agent': 'LibreChat-Agent-Events' },
        signal,
      });
    } catch {
      /** Told by the signal, not the rejection, which each HTTP client words its own way. */
      throw new LinearError(signal.aborted ? 'timeout' : 'network');
    }
  }

  /** A reply's JSON, or `null` when it does not parse; the caller rejects both alike. */
  function read(response: Response): Promise<unknown> {
    return response.json().catch(() => null);
  }

  /** How long Linear asked for: its `Retry-After`, else until its request window resets. */
  function wait(response: Response): number {
    const after = Number(response.headers.get('retry-after'));
    const reset = Number(response.headers.get('x-ratelimit-requests-reset'));
    if (Number.isFinite(after) && after > 0) {
      return Math.min(Math.ceil(after * 1000), MAX_WAIT_MS);
    }
    const until = Number.isFinite(reset) && reset > now() ? reset - now() : LIMIT_WAIT_MS;
    return Math.min(Math.ceil(until), MAX_WAIT_MS);
  }

  /** A limited reply starts a pause for the workspace, so a burst does not keep asking. */
  function pause(workspace: string | null, response: Response): Failure {
    const ms = wait(response);
    if (workspace != null) {
      /** Set as the newest entry, so a workspace limited again is not the next one dropped. */
      cooldowns.delete(workspace);
      if (cooldowns.size >= capacity) {
        for (const oldest of cooldowns.keys()) {
          cooldowns.delete(oldest);
          break;
        }
      }
      cooldowns.set(workspace, now() + ms);
    }
    return fail('limited', ms);
  }

  /** One GraphQL request with a token; `workspace` is whose pause a limit starts. */
  async function ask(
    access: string,
    workspace: string | null,
    query: string,
    variables: Data,
  ): Promise<Reply<Data>> {
    const response = await send(GRAPHQL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access}` },
      body: JSON.stringify({ query, variables }),
    });
    const body = await read(response);
    const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
    const said = errors.length > 0 ? refusal(errors[0]) : null;
    if (response.status === 429 || said === 'limited') {
      return pause(workspace, response);
    }
    if (response.status === 401 || said === 'credential') {
      return fail('credential');
    }
    if (response.status === 403 || said === 'forbidden') {
      return fail('forbidden');
    }
    if (said === 'invalid') {
      return fail('invalid');
    }
    if (!response.ok || errors.length > 0 || !isRecord(body) || !isRecord(body.data)) {
      throw new LinearError('upstream', response.status);
    }
    return { ok: true, value: body.data };
  }

  /** As `ask`, for a workspace: with its held token, unless it is paused or holds none. */
  async function within(
    workspace: Workspace,
    query: string,
    variables: Data,
  ): Promise<Reply<Data>> {
    const id = typeof workspace === 'string' ? workspace : workspace.id;
    if (!isUuid(id)) {
      return fail('invalid');
    }
    const key = id.toLowerCase();
    const until = cooldowns.get(key);
    if (until != null && until > now()) {
      return fail('limited', until - now());
    }
    const access = await (typeof workspace === 'string'
      ? deps.tokens.get(key)
      : workspace.access());
    if (access == null || access.length === 0) {
      return fail('credential');
    }
    return ask(access, key, query, variables);
  }

  /** The callback address; its absence is the caller's configuration error, not Linear's. */
  function callback(): string {
    if (config.redirect == null) {
      throw new Error('Connecting a Linear workspace needs the callback address');
    }
    return config.redirect;
  }

  function authorize(state: string): string {
    if (!STATE.test(state)) {
      throw new RangeError('An install state must be a plain token');
    }
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: config.id,
      redirect_uri: callback(),
      scope: LINEAR_EVENT_SCOPES.join(','),
      state,
      actor: 'app',
      /** Linear then asks which workspace every time, so a second one can be connected. */
      prompt: 'consent',
    });
    return `${AUTHORIZE}?${query.toString()}`;
  }

  /** The token endpoint, for a code or a refresh token; `spent` is what a refused grant means. */
  async function token(
    grant: Record<string, string>,
    spent: 'code' | 'revoked',
  ): Promise<Reply<Credentials>> {
    const asked = now();
    const response = await send(TOKEN, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...grant,
        client_id: config.id,
        client_secret: config.secret,
      }).toString(),
    });
    if (response.status === 429) {
      return pause(null, response);
    }
    const body = await read(response);
    const error = isRecord(body) && typeof body.error === 'string' ? body.error : undefined;
    if (response.status === 401 || (error != null && CLIENT_REFUSALS.has(error))) {
      return fail('credential');
    }
    if (error != null && GRANT_REFUSALS.has(error)) {
      return fail(spent);
    }
    if (!response.ok || !isRecord(body)) {
      throw new LinearError('upstream', response.status);
    }
    const { access_token: access, refresh_token: next, expires_in: lifetime, scope } = body;
    if (
      typeof access !== 'string' ||
      !OPAQUE.test(access) ||
      typeof next !== 'string' ||
      !OPAQUE.test(next) ||
      typeof lifetime !== 'number' ||
      lifetime <= 0
    ) {
      throw new LinearError('upstream', response.status);
    }
    /** Linear sends scopes as one string; applications older than December 2023 get a list. */
    const listed: unknown[] = typeof scope === 'string' ? scope.split(/[\s,]+/) : [];
    const granted = Array.isArray(scope) ? scope : listed;
    return {
      ok: true,
      value: {
        access,
        refresh: next,
        expiresAt: asked + lifetime * 1000,
        scopes: granted.filter(
          (name): name is string => typeof name === 'string' && name.length > 0,
        ),
      },
    };
  }

  async function redeem(code: string): Promise<Reply<Credentials>> {
    if (!OPAQUE.test(code)) {
      return fail('code');
    }
    return token({ grant_type: 'authorization_code', code, redirect_uri: callback() }, 'code');
  }

  async function refresh(spent: string): Promise<Reply<Credentials>> {
    if (!OPAQUE.test(spent)) {
      return fail('revoked');
    }
    return token({ grant_type: 'refresh_token', refresh_token: spent }, 'revoked');
  }

  async function identify(access: string): Promise<Reply<Identity>> {
    if (!OPAQUE.test(access)) {
      return fail('credential');
    }
    const reply = await ask(access, null, IDENTIFY, {});
    if (!reply.ok) {
      return reply;
    }
    const viewer = isRecord(reply.value.viewer) ? reply.value.viewer : {};
    const organization = isRecord(viewer.organization) ? viewer.organization : {};
    if (!isUuid(viewer.id) || !isUuid(organization.id) || typeof organization.name !== 'string') {
      throw new LinearError('upstream', 200);
    }
    if (typeof viewer.app !== 'boolean') {
      throw new LinearError('upstream', 200);
    }
    if (!viewer.app) {
      return fail('forbidden');
    }
    return {
      ok: true,
      value: {
        workspace: organization.id.toLowerCase(),
        name: organization.name.slice(0, 100),
        user: viewer.id.toLowerCase(),
      },
    };
  }

  async function member(workspace: string, user: string): Promise<Reply<Member>> {
    if (!isUuid(user)) {
      return fail('invalid');
    }
    const reply = await within(workspace, MEMBER, { id: user.toLowerCase() });
    if (!reply.ok) {
      return reply;
    }
    const found = isRecord(reply.value.user) ? reply.value.user : {};
    const { active, guest, app } = found;
    if (typeof active !== 'boolean' || typeof guest !== 'boolean' || typeof app !== 'boolean') {
      throw new LinearError('upstream', 200);
    }
    return { ok: true, value: { member: active && !guest && !app, active, guest, app } };
  }

  async function session(workspace: string, id: string): Promise<Reply<Session>> {
    if (!isUuid(id)) {
      return fail('invalid');
    }
    const reply = await within(workspace, SESSION, { id: id.toLowerCase() });
    if (!reply.ok) {
      return reply;
    }
    const found = isRecord(reply.value.agentSession) ? reply.value.agentSession : {};
    const owner = isRecord(found.appUser) ? found.appUser.id : undefined;
    const issue = isRecord(found.issue) ? found.issue.id : undefined;
    if (
      !isUuid(found.id) ||
      typeof found.status !== 'string' ||
      !WORD.test(found.status) ||
      !isUuid(owner)
    ) {
      throw new LinearError('upstream', 200);
    }
    return {
      ok: true,
      value: {
        id: found.id.toLowerCase(),
        status: found.status,
        app: owner.toLowerCase(),
        ...(isUuid(issue) && { issue: issue.toLowerCase() }),
      },
    };
  }

  async function say(workspace: Workspace, activity: Activity): Promise<Reply<string>> {
    const { content } = activity;
    if (activity.ephemeral === true && content.type !== 'thought' && content.type !== 'action') {
      throw new RangeError('Only a thought or an action can be ephemeral');
    }
    if (!isUuid(activity.session) || (activity.id != null && !isUuid(activity.id))) {
      return fail('invalid');
    }
    const reply = await within(workspace, SAY, {
      input: {
        agentSessionId: activity.session.toLowerCase(),
        /** Named field by field, so nothing else on the caller's object is sent. */
        content:
          content.type === 'action'
            ? {
                type: 'action',
                action: content.action,
                parameter: content.parameter,
                result: content.result,
              }
            : { type: content.type, body: content.body },
        ...(activity.ephemeral === true && { ephemeral: true }),
        ...(activity.id != null && { id: activity.id.toLowerCase() }),
      },
    });
    if (!reply.ok) {
      return reply;
    }
    const made = isRecord(reply.value.agentActivityCreate) ? reply.value.agentActivityCreate : {};
    const id = isRecord(made.agentActivity) ? made.agentActivity.id : undefined;
    if (made.success !== true || !isUuid(id)) {
      throw new LinearError('upstream', 200);
    }
    return { ok: true, value: id.toLowerCase() };
  }

  async function link(workspace: string, id: string, urls: ExternalUrl[]): Promise<Reply<true>> {
    if (!isUuid(id) || urls.length === 0) {
      return fail('invalid');
    }
    const reply = await within(workspace, LINK, {
      id: id.toLowerCase(),
      input: { addedExternalUrls: urls.map(({ label, url }) => ({ label, url })) },
    });
    if (!reply.ok) {
      return reply;
    }
    const made = isRecord(reply.value.agentSessionUpdate) ? reply.value.agentSessionUpdate : {};
    if (made.success !== true) {
      throw new LinearError('upstream', 200);
    }
    return { ok: true, value: true };
  }

  async function comment(
    workspace: Workspace,
    input: { issue: string; body: string; id?: string },
  ): Promise<Reply<string>> {
    if (!isUuid(input.issue) || (input.id != null && !isUuid(input.id))) {
      return fail('invalid');
    }
    const reply = await within(workspace, COMMENT, {
      input: {
        issueId: input.issue.toLowerCase(),
        body: input.body,
        ...(input.id != null && { id: input.id.toLowerCase() }),
      },
    });
    if (!reply.ok) {
      return reply;
    }
    const made = isRecord(reply.value.commentCreate) ? reply.value.commentCreate : {};
    const id = isRecord(made.comment) ? made.comment.id : undefined;
    if (made.success !== true || !isUuid(id)) {
      throw new LinearError('upstream', 200);
    }
    return { ok: true, value: id.toLowerCase() };
  }

  return { authorize, redeem, refresh, identify, member, session, say, link, comment };
}
