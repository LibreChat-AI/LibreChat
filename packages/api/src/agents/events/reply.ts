import { logger } from '@librechat/data-schemas';
import type { TriggerRunAnswering, TriggerRuns, TriggerRunRef } from '@librechat/data-schemas';
import type { Connection, Subscription, SubscriptionAction } from 'librechat-data-provider';
import type { Env, ReplyResult, ReplyTarget, Source } from './provider';
import type { EventsConfigSource } from './settings';
import type { Providers } from './providers';
import { parseItemKey as parseLinearItem } from './linear/item';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isId, parseItemKey } from './item';
import { eventSettings } from './settings';
import { bounded } from './post';

export { bounded, stableUuid, REPLY_MAX } from './post';

/** Whether a subscription asks for its runs' answers to be posted back. */
export function replies(subscription: Pick<Subscription, 'after'>): boolean {
  return (subscription.after ?? []).some((action: SubscriptionAction) => action.kind === 'reply');
}

/**
 * Where a run's answer would go, read from the event its delivery carried: the item's stored
 * key and the comment thread. `null` for an event about no item, such as a webhook delivery.
 */
export function replyTarget(detail: unknown): ReplyTarget | null {
  if (detail == null || typeof detail !== 'object') return null;
  const { item, thread } = detail as { item?: unknown; thread?: unknown };
  const key =
    item != null && typeof item === 'object' ? (item as { key?: unknown }).key : undefined;
  if (typeof key !== 'string' || key.length === 0 || key.length > 256) return null;
  return {
    item: key,
    ...(typeof thread === 'string' && /^\d{1,20}$/.test(thread) && { thread }),
  };
}

/** Model guidance for the recorded destination. No provider-supplied text becomes instructions. */
export function replyInstructions(
  target: ReplyTarget,
  connection: Pick<Connection, 'provider' | 'kind'>,
): string | undefined {
  let destination: string;
  if (connection.provider === 'github' && connection.kind !== 'github_token') {
    if (parseItemKey(target.item) == null) return;
    if (target.thread != null && !isId(Number(target.thread))) return;
    destination =
      target.thread == null
        ? 'a comment on the GitHub pull request that triggered this run'
        : 'a reply in the GitHub pull request review thread that triggered this run';
  } else if (connection.provider === 'linear') {
    const item = parseLinearItem(target.item);
    if (item == null) return;
    destination =
      item.kind === 'session'
        ? 'a response in the Linear agent session that triggered this run'
        : 'a comment on the Linear issue that triggered this run';
  } else {
    return;
  }
  return `LibreChat will post your final answer as ${destination}. Write the answer for that audience. You do not need to post it yourself or ask someone else to relay it.`;
}

type Part = { type?: unknown; text?: unknown };

/** The text of an answer as a message holds it: its text parts, or its plain text. */
export function answerText(message: { text?: unknown; content?: unknown } | null): string {
  if (message == null) return '';
  if (Array.isArray(message.content)) {
    const parts = (message.content as Part[])
      .filter((part) => part?.type === 'text')
      .map((part) => {
        const { text } = part;
        if (typeof text === 'string') return text;
        const value =
          text != null && typeof text === 'object'
            ? (text as { value?: unknown }).value
            : undefined;
        return typeof value === 'string' ? value : '';
      })
      .filter((text) => text.trim().length > 0);
    if (parts.length > 0) return parts.join('\n\n').trim();
  }
  return typeof message.text === 'string' ? message.text.trim() : '';
}

/**
 * Reads the answer a run left in its conversation, for its owner: the latest message the agent
 * wrote within the run's own generation (`getRunAnswer`, a database method). A grouped or
 * watched conversation takes later turns, so the conversation's latest message can be a later
 * run's; a turn saves its answer before its run ends, and the next generation starts after,
 * so the window holds only this run's. Only the text is read here.
 */
export function createAnswerReader(
  getRunAnswer: (params: {
    user: string;
    conversationId: string;
    from?: Date;
    to?: Date;
  }) => Promise<{ text?: unknown; content?: unknown } | null>,
): (conversationId: string, user: string, window?: AnswerWindow) => Promise<string> {
  return async (conversationId, user, window = {}) =>
    answerText(await getRunAnswer({ user, conversationId, ...window }));
}

/** The span a run's own generation wrote in: from its creation to the run's end. */
export interface AnswerWindow {
  from?: Date;
  to?: Date;
}

/** The stable code each provider refusal is recorded as on the run. */
const CODES: Readonly<Record<Extract<ReplyResult, { ok: false }>['code'], string>> = {
  forbidden: 'reply_forbidden',
  missing: 'reply_missing',
  limited: 'reply_limited',
  credential: 'reply_unavailable',
  invalid: 'reply_unavailable',
  unavailable: 'reply_unavailable',
};

export interface ReplyDeps {
  runs: Pick<TriggerRuns, 'answering' | 'answered'>;
  /** The answer a run left in its conversation, within its generation; empty when none. */
  answer: (conversationId: string, user: string, window?: AnswerWindow) => Promise<string>;
  /** The source that posts for a connection's provider, or `null` when it is not configured. */
  source: (connection: Connection) => Promise<Source | null>;
}

/** The words a waiting item is told when the run did not finish. */
export const FAILED_REPLY = 'The agent could not finish this. Try again, or ask its owner.';

/** What an item a person asked to stop is told, once the run they stopped has ended. */
export const STOPPED_REPLY = 'Stopped.';

/** The words a waiting item is told when the run finished without writing an answer. */
export const EMPTY_REPLY =
  'The agent finished without a written answer. Its conversation shows what it did.';

/**
 * Posts an ended run's answer back where its event came from, once: the run's row is claimed
 * first, so a replay or another replica posts nothing, and a crash after the claim leaves it
 * unsent rather than sent twice. A run that did not succeed posts only to an item that waits on
 * an answer. Never throws; how it went is recorded on the run, by code.
 */
export async function deliverReply(
  deps: ReplyDeps,
  input: {
    ref: TriggerRunRef;
    /** The run's delivery key: what a provider that takes a caller's id names the post by. */
    key: string;
    owner: string;
    status: string;
    /** The run's connection, read only once a reply is claimed. */
    connection: () => Promise<Connection | null>;
  },
): Promise<void> {
  let claimed: TriggerRunAnswering | null = null;
  try {
    claimed = await deps.runs.answering(input.ref);
    if (claimed == null) return;
    const target: ReplyTarget = {
      item: claimed.reply.item,
      ...(claimed.reply.thread != null && { thread: claimed.reply.thread }),
    };
    const connection = await input.connection();
    const source = connection == null ? null : await deps.source(connection);
    if (source?.reply == null || connection?.installation == null) {
      await deps.runs.answered(input.ref, { state: 'failed', code: 'reply_unconfigured' });
      return;
    }
    // The row's own outcome decides what is posted, not the caller's: a replayed delivery
    // never posts a run's answer as a failure, or the other way.
    const succeeded = (claimed.status ?? input.status) === 'success';
    if (!succeeded && source.reply.awaits?.(target) !== true) {
      await deps.runs.answered(input.ref, { state: 'failed', code: 'run_failed' });
      return;
    }
    // A person asked the item to stop while the run went: it is told so, however the run ended.
    if (claimed.stopRequested === true) {
      const posted = await source.reply.post(
        String(connection.installation),
        target,
        STOPPED_REPLY,
        input.key,
        'answer',
      );
      await deps.runs.answered(
        input.ref,
        posted.ok
          ? { state: 'sent', code: 'stopped' }
          : { state: 'failed', code: CODES[posted.code] },
      );
      return;
    }
    let body = FAILED_REPLY;
    if (succeeded) {
      body =
        claimed.conversationId != null
          ? await deps.answer(claimed.conversationId, input.owner, {
              ...(claimed.jobCreatedAt != null && { from: claimed.jobCreatedAt }),
              ...(claimed.settledAt != null && { to: claimed.settledAt }),
            })
          : '';
    }
    // An item that waits on an answer is never left without one, even when the run wrote none.
    const awaited = source.reply.awaits?.(target) === true;
    if (body.length === 0 && !awaited) {
      await deps.runs.answered(input.ref, { state: 'failed', code: 'reply_empty' });
      return;
    }
    const posted = await source.reply.post(
      String(connection.installation),
      target,
      bounded(body.length > 0 ? body : EMPTY_REPLY),
      input.key,
      succeeded && body.length > 0 ? 'answer' : 'error',
    );
    await deps.runs.answered(
      input.ref,
      posted.ok ? { state: 'sent' } : { state: 'failed', code: CODES[posted.code] },
    );
  } catch (error) {
    logger.warn('[events] a run answer could not be posted back', getSafeErrorMetadata(error));
    if (claimed != null) {
      await deps.runs
        .answered(input.ref, { state: 'failed', code: 'reply_unavailable' })
        .catch(() => undefined);
    }
  }
}

/**
 * The source that posts for a connection, as the deployment's events config now resolves it:
 * `null` while events are off or the connection's provider is not configured.
 */
export function createReplySources(deps: {
  getAppConfig: (options: { baseOnly: true }) => Promise<EventsConfigSource | null | undefined>;
  env: Env;
  /** The providers, opened with where installs keep their tokens. */
  providers: Pick<Providers, 'get'>;
}): (connection: Connection) => Promise<Source | null> {
  return async (connection) => {
    const config = (await deps.getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events;
    const settings = eventSettings(config, deps.env);
    if (settings == null) return null;
    return deps.providers.get(connection.provider, settings) ?? null;
  };
}
