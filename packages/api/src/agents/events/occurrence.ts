import type { AgentEventProvider, AgentEventType } from 'librechat-data-provider';
import type { Item } from './item';

/**
 * The bounds a deployment may want to change. The caller passes them, read from its own
 * configuration and already validated as positive integers; `LIMITS` is what applies when it
 * passes none.
 */
export interface Limits {
  /**
   * Longest copy of a review's or a comment's text, in characters. It is an excerpt for the
   * turn's first message, which also links to the full text, and it bounds what a stranger
   * can put in a queued delivery and in front of the model.
   */
  excerpt: number;
  /** Text retained from a Linear agent session. When absent, use `excerpt`. */
  linearSessionPrompt?: number;
  /** Most pull requests one check suite becomes events for; the rest are left out. */
  fanout: number;
}

export const LIMITS: Readonly<Required<Limits>> = {
  excerpt: 2000,
  linearSessionPrompt: 8192,
  fanout: 10,
};

/** What each event type is called by its provider: for GitHub, the header and the action. */
export interface Entry {
  provider: AgentEventProvider;
  event: string;
  action: string;
}

/** Who caused an event. For a review or a comment this is its author. */
export interface Actor {
  /**
   * The provider's id of the account: a number for GitHub, the provider's own id for another.
   * Absent when the provider names an actor without one.
   */
  id?: number | string;
  /**
   * The account as it is shown: GitHub's login, which is also what its actor rule is asked
   * about, or the name another provider gives.
   */
  login: string;
  /** True for an account GitHub types as a bot, such as an app's own. */
  bot: boolean;
  /**
   * The author's relation to the repository as GitHub reports it on reviews and comments,
   * lower-cased: `owner`, `member`, `collaborator`, `contributor`, `none` and so on. It is a
   * hint for filtering, not proof of write access.
   */
  association?: string;
}

export interface Repo {
  id: number;
  /** `owner/name` as it reads today. Display text and filter input; never an identity. */
  name: string;
}

/**
 * One thing that happened to one item, reduced to what routing and the turn's first message
 * need. Every field is copied by name from the payload, so nothing else in a delivery can
 * reach a queue, a log or a prompt through it. Identity fields are required and exact; the
 * display fields are optional, bounded, and dropped when they do not read cleanly or are
 * longer than anything GitHub sends.
 */
export interface Occurrence {
  type: AgentEventType;
  item: Item;
  /** Who caused it; absent for an event no one is named as causing, such as a webhook delivery. */
  actor?: Actor;
  /** The repository it is about; absent for an event about none. */
  repo?: Repo;
  /**
   * The install that delivered the event, when the payload names one: GitHub's numeric
   * installation id, or another provider's own id for the same thing, such as a workspace.
   */
  installation?: number | string;
  /**
   * The item as its provider spells it where a pull request's `owner/name#123` does not
   * apply, such as a Linear issue's `ENG-123`. Display text; never an identity.
   */
  label?: string;
  /** The team an issue belongs to, for a provider whose items are filed by team. */
  team?: { id: string; key?: string };
  /**
   * The account a comment was written as, where the provider names it apart from the actor.
   * Used to recognise the deployment's own app; never shown.
   */
  author?: string;
  /**
   * The comment thread an event happened in, by the provider's id, where a reply goes under it
   * rather than on the item: a review comment's own id on GitHub. Never shown.
   */
  thread?: string;
  /**
   * A person asked the agent working on the item to stop, such as with Stop in a Linear agent
   * session. Such an event starts no run: it ends the item's running turn.
   */
  stop?: boolean;
  /** Unix time in milliseconds, from the payload. */
  occurredAt: number;
  /** The pull request's title, at most 256 characters. */
  title?: string;
  /**
   * A review's verdict (`approved`, `changes_requested`, `commented`), a check suite's
   * conclusion (`success`, `failure`, ...), or `merged` or `closed` for a closed pull request.
   * For an issue, its workflow state by the name its workspace gave it.
   */
  state?: string;
  /** The page of the review, the comment or the pull request. */
  url?: string;
  /** The event text, capped by the provider’s configured bound, with credentials removed. */
  text?: string;
  /** The commit a review, a review comment or a check suite applies to. */
  sha?: string;
  /**
   * The branch the pull request merges into, when the payload names it: not on a comment in
   * the pull request's conversation, which GitHub sends as an issue comment.
   */
  branch?: string;
  /**
   * The pull request's labels, when the payload lists them: not on a check suite. An empty
   * list means the payload lists none.
   */
  labels?: string[];
  /**
   * The sender's own name for the event, for a provider whose senders name their events, such
   * as `invoice.paid`: a short plain token, matched by a subscription's `types` filter.
   */
  kind?: string;
  /** The body's size in bytes as it arrived, for an event whose body is shown as it was sent. */
  bytes?: number;
}

/**
 * Why a delivery produced no event. `event` and `action` mean the catalog does not list it;
 * `item` means it is listed but is not about something that can be watched, such as a comment
 * on a plain issue or a check suite that names no pull request. All three are expected, and
 * the delivery should be acknowledged and dropped.
 */
export type Ignored = 'event' | 'action' | 'item';

export type Outcome =
  | { ok: true; value: Occurrence[] }
  | { ok: false; error: { code: 'ignored'; reason: Ignored } }
  /** A listed event whose payload could not be read; `field` is the first path that failed. */
  | { ok: false; error: { code: 'malformed'; field: string } };
