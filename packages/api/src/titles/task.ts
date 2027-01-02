import { randomUUID } from 'node:crypto';
import { withGenerationWrites } from '@librechat/data-schemas';
import type { ConversationMethods } from '@librechat/data-schemas';
import type {
  TitleOwner,
  TitleResult,
  TitleSettlement,
  TitleSubscriber,
  TitleSubscription,
} from './stream';
import type { ConversationWriteContext } from '~/conversations/save';
import { getSafeErrorMetadata } from '~/utils/errors';
import { titleKey } from './stream';

/** How long an attempt's claim on a conversation's title lasts without renewal. A live attempt
 *  renews it every third of this, however long its turn or `titleMs`; a process that dies
 *  mid-attempt holds the claim at most this long. */
export const TITLE_LEASE_MS: number = 30 * 60_000;
/** Matches `/gen_title`'s cache entry, which older clients still poll. */
const LEGACY_CACHE_TTL_MS = 120_000;

/** The attempt that currently owns a conversation's title, shared across replicas. */
export type TitleMarker = { attempt: string; expiresAt: number };

/** What `cancel` leaves for an attempt on another replica. It names no attempt, so that attempt
 *  drops its title, and it is already expired, so no browser waits for one. */
const CANCELLED: TitleMarker = { attempt: 'cancelled', expiresAt: 0 };

export type TitleMarkers = {
  get: (key: string) => Promise<TitleMarker | undefined>;
  set: (key: string, marker: TitleMarker, ttl: number) => Promise<unknown>;
  delete: (key: string) => Promise<unknown>;
  /** Atomically writes `marker` only when no live (unexpired) marker exists for `key`. */
  claim?: (key: string, marker: TitleMarker, ttl: number) => Promise<boolean>;
};

/** `/gen_title`'s string cache, kept filled for clients that still poll it. */
export type LegacyTitleCache = {
  set: (key: string, title: string, ttl: number) => Promise<unknown>;
};

type Logger = {
  debug: (message: string, metadata?: Record<string, unknown>) => void;
  error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
};

export type TitleTaskDependencies = Pick<
  ConversationMethods,
  'saveConvo' | 'getConvoTitleState'
> & {
  markers: TitleMarkers;
  cache: LegacyTitleCache;
  stream: {
    settle: (owner: TitleOwner, settlement: TitleSettlement) => Promise<void>;
    subscribe: (owner: TitleOwner, subscriber: TitleSubscriber) => TitleSubscription;
  };
  logger: Logger;
};

export type TitleRun = {
  /** Produces the title. Aborted by `stop`, `discard`, cancellation or the deadline. */
  generate: (signal: AbortSignal) => Promise<string | null | undefined>;
  /** Resolves once the conversation row exists; a generated title never creates the row. */
  ready?: Promise<void>;
  timeoutMs: number;
};

export type TitleAttempt = {
  readonly id: string;
  /** Generates, saves, then settles. Never rejects; resolves with the saved title once settled. */
  run: (input: TitleRun) => Promise<TitleResult | undefined | void>;
  /** Cancels a generation still in flight. A title that already finished is still saved. */
  stop: () => void;
  /** Cancels the attempt outright: nothing it generates is saved. */
  discard: () => void;
  /** Settles an attempt that never ran. A no-op once `run` has started. */
  release: () => Promise<void>;
};

export type TitleAdmitOwner = TitleOwner & { ctx: ConversationWriteContext };

export type TitleTasks = {
  /** Claims the conversation's title for a new attempt before the browser can ask about it.
   *  With `{ ifIdle: true }`, atomically returns `null` when a live attempt already owns it. */
  admit(owner: TitleAdmitOwner): Promise<TitleAttempt>;
  admit(owner: TitleAdmitOwner, options: { ifIdle: true }): Promise<TitleAttempt | null>;
  /** Ends any attempt for the conversation, on whichever replica runs it. */
  cancel: (owner: TitleOwner) => Promise<void>;
};

const PLACEHOLDERS = new Set(['', 'New Chat']);

/** A manual rename counts whatever it says; a generated or default title must be a real one. */
export const hasTitle = (
  state: { title?: string | null; titleSetByUser?: boolean } | null | undefined,
): boolean =>
  state?.title != null && (state.titleSetByUser === true || !PLACEHOLDERS.has(state.title));

/** Conversation-scoped title attempts that outlive the chat turn that admitted them. */
export function createTitleTasks(deps: TitleTaskDependencies): TitleTasks {
  const local = new Map<string, { id: string; discard: (fromCancel?: boolean) => void }>();

  /** Whether a newer attempt or a cancellation took the conversation over. A missing marker is
   *  neither: it was lost or outlived its lease, and the fill-only save still protects the row. */
  const replaced = async (key: string, id: string): Promise<boolean> =>
    ((await deps.markers.get(key))?.attempt ?? id) !== id;

  /** Announces the end of an attempt unless a newer one owns the conversation by now. */
  const settle = async (owner: TitleOwner, id: string, title?: TitleResult): Promise<void> => {
    const key = titleKey(owner);
    if (local.get(key)?.id === id) local.delete(key);
    const marker = await deps.markers.get(key);
    if (marker != null && marker.attempt !== id) return;
    if (marker != null) await deps.markers.delete(key);
    await deps.stream.settle(owner, { attempt: id, ...(title != null && { title }) });
  };

  /** Saves through the fill-only generated-title filter: a manual rename or an earlier title
   *  wins, and a deleted conversation is never recreated. Returns what the row now holds. */
  const save = async (
    owner: TitleOwner,
    ctx: ConversationWriteContext,
    title: string,
  ): Promise<TitleResult | undefined> => {
    const saved = await withGenerationWrites(() =>
      deps.saveConvo(
        ctx,
        { conversationId: owner.conversationId, title },
        {
          context: 'titleTask',
          titleSource: 'generated',
          noUpsert: true,
          preserveUpdatedAt: true,
          appendMessageIds: [],
          omitMessages: true,
        },
      ),
    );
    if (saved != null && 'message' in saved) {
      throw new Error('Conversation title persistence failed');
    }
    const current = saved ?? (await deps.getConvoTitleState(owner.userId, owner.conversationId));
    if (current == null || !hasTitle(current)) return undefined;
    return {
      conversationId: owner.conversationId,
      title: current.title as string,
      ...(current.titleSetByUser === true && { titleSetByUser: true }),
      ...(current.titleRevision != null && { titleRevision: current.titleRevision }),
    };
  };

  async function admit(owner: TitleAdmitOwner): Promise<TitleAttempt>;
  async function admit(
    owner: TitleAdmitOwner,
    options: { ifIdle: true },
  ): Promise<TitleAttempt | null>;
  async function admit(
    { ctx, ...owner }: TitleAdmitOwner,
    options?: { ifIdle?: boolean },
  ): Promise<TitleAttempt | null> {
    const id = randomUUID();
    const key = titleKey(owner);
    const controller = new AbortController();
    let state: 'admitted' | 'running' | 'settled' = 'admitted';
    let discarded = false;
    let cancelled = false;
    const discard = (fromCancel = false) => {
      discarded = true;
      cancelled ||= fromCancel;
      controller.abort();
    };
    const marker: TitleMarker = { attempt: id, expiresAt: Date.now() + TITLE_LEASE_MS };
    let fenced = false;

    if (options?.ifIdle === true) {
      if (local.has(key)) return null;
      local.set(key, { id, discard });
      try {
        fenced =
          deps.markers.claim != null
            ? await deps.markers.claim(key, marker, TITLE_LEASE_MS)
            : (await deps.markers.get(key).then((m) => m == null || m.expiresAt <= Date.now())) &&
              (await deps.markers.set(key, marker, TITLE_LEASE_MS)) !== false;
      } catch (error) {
        deps.logger.error(
          '[titles] Failed to claim title retry attempt',
          getSafeErrorMetadata(error),
        );
      }
      if (!fenced || discarded) {
        if (local.get(key)?.id === id) local.delete(key);
        if (fenced && (await deps.markers.get(key).catch(() => undefined))?.attempt === id) {
          await deps.markers.delete(key).catch(() => undefined);
        }
        return null;
      }
    } else {
      local.get(key)?.discard();
      local.set(key, { id, discard });
      /** Without a shared marker the attempt cannot be fenced or seen by the browser, which then
       *  polls; the fill-only save still keeps renames and deletions safe, so the title still runs. */
      try {
        fenced = (await deps.markers.set(key, marker, TITLE_LEASE_MS)) !== false;
      } catch (error) {
        deps.logger.error('[titles] Failed to admit title attempt', getSafeErrorMetadata(error));
      }
    }

    /** A deletion on any replica publishes a cancellation without an attempt id. */
    const watch = fenced
      ? deps.stream.subscribe(owner, {
          onSettled: (settlement) => {
            if (settlement.attempt == null) discard(true);
          },
          onError: () => undefined,
        })
      : undefined;
    /** Not awaited: admission must not wait on the transport. */
    watch?.ready?.catch((error) =>
      deps.logger.error(
        '[titles] Failed to watch for title cancellation',
        getSafeErrorMetadata(error),
      ),
    );
    const renew = async () => {
      if (discarded || state === 'settled') return;
      const marker = await deps.markers.get(key);
      if (marker == null) return;
      if (marker.attempt !== id) {
        discard();
        return;
      }
      await deps.markers.set(
        key,
        { attempt: id, expiresAt: Date.now() + TITLE_LEASE_MS },
        TITLE_LEASE_MS,
      );
    };
    const renewal = fenced
      ? setInterval(() => {
          renew().catch((error) =>
            deps.logger.error('[titles] Failed to renew title lease', getSafeErrorMetadata(error)),
          );
        }, TITLE_LEASE_MS / 3)
      : undefined;
    renewal?.unref?.();
    const end = () => {
      state = 'settled';
      if (renewal != null) clearInterval(renewal);
      watch?.unsubscribe();
    };

    const release = async () => {
      if (state !== 'admitted') return;
      end();
      if (cancelled) {
        if (local.get(key)?.id === id) local.delete(key);
        return;
      }
      try {
        await settle(owner, id);
      } catch (error) {
        deps.logger.error('[titles] Failed to release title attempt', getSafeErrorMetadata(error));
      }
    };

    const run = async ({
      generate,
      ready,
      timeoutMs,
    }: TitleRun): Promise<TitleResult | undefined> => {
      if (state !== 'admitted') return undefined;
      state = 'running';
      let result: TitleResult | undefined;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
        const title = discarded ? undefined : await generate(signal);
        await ready;
        if (title && !discarded && (!fenced || !(await replaced(key, id)))) {
          result = await save(owner, ctx, title);
        } else if (title && !discarded) {
          deps.logger.debug('[titles] Title attempt no longer owns the conversation', { id });
        }
        if (result != null) {
          await deps.cache.set(
            `${owner.userId}-${owner.conversationId}`,
            result.title,
            LEGACY_CACHE_TTL_MS,
          );
        }
      } catch (error) {
        result = undefined;
        deps.logger.error('[titles] Title attempt failed', getSafeErrorMetadata(error));
      } finally {
        end();
        if (cancelled) {
          if (local.get(key)?.id === id) local.delete(key);
        } else {
          try {
            await settle(owner, id, result);
          } catch (error) {
            deps.logger.error(
              '[titles] Failed to settle title attempt',
              getSafeErrorMetadata(error),
            );
          }
        }
      }
      return result;
    };

    return {
      id,
      run,
      release,
      discard,
      stop: () => controller.abort(),
    };
  }

  const cancel: TitleTasks['cancel'] = async (owner) => {
    const key = titleKey(owner);
    const marker = await deps.markers.get(key);
    const held = local.get(key);
    held?.discard(true);
    local.delete(key);
    if (marker == null) return;
    if (marker.attempt === held?.id) {
      await deps.markers.delete(key);
    } else {
      await deps.markers.set(key, CANCELLED, TITLE_LEASE_MS);
    }
    await deps.stream.settle(owner, {});
  };

  return { admit, cancel };
}
