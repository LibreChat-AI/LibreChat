import { logger } from '@librechat/data-schemas';
import type {
  ConnectionHookError,
  ConnectionHookNeed,
  Subscription,
} from 'librechat-data-provider';
import type { HeldToken, StoredHook } from '@librechat/data-schemas';
import type { HookCheck, Refusal, TokenHooks, TokenStore } from '../provider';
import type { ListedHook, TokenClient } from './token';
import type { Listed } from './catalog';
import { ReconcileStopped } from '../provider';
import { readTarget } from './token';
import { entries } from './catalog';
import { GitHubError } from './app';

/**
 * Where a subscription on a token connection needs webhooks: each repository entry of its
 * repository filter as `owner/name`, and each `owner/*` entry as that owner's organization. A
 * numeric id names no webhook and is left out. Lower-cased: GitHub compares names without case.
 */
export function targetsOf(filters: Subscription['filters']): string[] {
  const targets = new Set<string>();
  for (const entry of filters?.repositories ?? []) {
    const target = entry.endsWith('/*') ? entry.slice(0, -2) : entry;
    const read = readTarget(target);
    if (read == null || (read.name == null && !entry.endsWith('/*'))) continue;
    targets.add(target.toLowerCase());
  }
  return [...targets];
}

/** The GitHub events, as a webhook names them, that a subscription's event types arrive as. */
export function eventsOf(types: readonly string[]): string[] {
  const events = new Set<string>();
  for (const type of types) {
    if (Object.prototype.hasOwnProperty.call(entries, type)) {
      events.add(entries[type as Listed].event);
    }
  }
  return [...events];
}

/** Every GitHub event a watched pull request can send its conversation, as a webhook names it. */
const WATCHED = eventsOf(Object.keys(entries));

/**
 * Each target a connection's subscriptions need a webhook on, with the events it must send. A
 * subscription that lets its agent follow pull requests needs every event a watch can receive,
 * whatever it listens for itself: a watched pull request's conversation takes them all.
 */
export function wantedHooks(
  subscriptions: ReadonlyArray<Pick<Subscription, 'events' | 'filters' | 'watch'>>,
): Map<string, string[]> {
  const wanted = new Map<string, Set<string>>();
  for (const subscription of subscriptions) {
    const events = subscription.watch
      ? [...new Set([...eventsOf(subscription.events), ...WATCHED])]
      : eventsOf(subscription.events);
    if (events.length === 0) continue;
    for (const target of targetsOf(subscription.filters)) {
      const held = wanted.get(target) ?? new Set<string>();
      for (const event of events) held.add(event);
      wanted.set(target, held);
    }
  }
  return new Map([...wanted].map(([target, events]) => [target, [...events].sort()]));
}

/** A watched item's repository, from its label such as `owner/repo#123`; `null` otherwise. */
function watchedRepository(label: string): string | null {
  const [repo] = label.split('#');
  const read = readTarget(repo);
  return read?.name == null ? null : repo.toLowerCase();
}

/**
 * The webhooks a connection's subscriptions need, with every repository a live watch follows:
 * a watch keeps receiving whatever its subscription's filters say now, so its repository keeps
 * a webhook delivering everything a watch can receive until the watch ends.
 */
export function withWatched(
  wanted: Map<string, string[]>,
  labels: readonly string[],
): Map<string, string[]> {
  const next = new Map(wanted);
  for (const label of labels) {
    const repo = watchedRepository(label);
    if (repo == null) continue;
    const owner = repo.split('/')[0];
    // An organization's webhook already delivers for every repository of it.
    if (next.has(owner) && WATCHED.every((event) => next.get(owner)?.includes(event))) continue;
    next.set(repo, [...new Set([...(next.get(repo) ?? []), ...WATCHED])].sort());
  }
  return next;
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

/** A refusal as a webhook's error; an authorization code is no refusal a token can get. */
function errorOf(code: Refusal): ConnectionHookError {
  if (code === 'code') return 'credential';
  return code;
}

/**
 * What asking GitHub about one target ended in: its value, its refusal (with what the token
 * lacks, where GitHub said), or an outage.
 */
type Asked<T> =
  | { ok: true; value: T }
  | { ok: false; error: ConnectionHookError; need?: ConnectionHookNeed };

async function ask<T>(
  call: () => Promise<
    { ok: true; value: T } | { ok: false; error: { code: Refusal; need?: ConnectionHookNeed } }
  >,
): Promise<Asked<T>> {
  try {
    const reply = await call();
    if (reply.ok) return reply;
    const { need } = reply.error;
    return { ok: false, error: errorOf(reply.error.code), ...(need != null && { need }) };
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    logger.warn('[events] GitHub could not be asked about a token connection webhook', {
      code: error.code,
      ...(error.status != null && { status: error.status }),
    });
    return { ok: false, error: 'unavailable' };
  }
}

/**
 * A token connection's webhooks kept in line with its subscriptions: one webhook on each
 * repository or organization a subscription filters for, delivering the events every
 * subscription there listens for, posting to the connection's own address and signed with its
 * secret. A webhook no subscription needs any more is deleted.
 *
 * Reconciling is idempotent: a webhook is found again by the id stored for it, or by its address
 * when that is lost, so one deleted at GitHub is made again and none is made twice. What GitHub
 * refused is stored with its reason and asked again on the next pass; an outage keeps what was
 * known. Nothing here logs a token, a secret or a response body.
 */
export function gitHubTokenHooks(client: TokenClient, store: TokenStore): TokenHooks {
  /**
   * The webhook GitHub holds for this connection on a target: by its stored id, else the address
   * it was recorded with, else the deployment's address now.
   */
  function ours(listed: ListedHook[], stored: StoredHook | undefined, url: string) {
    return (
      (stored?.id != null && listed.find((hook) => hook.id === stored.id)) ||
      (stored?.url != null && listed.find((hook) => hook.url === stored.url)) ||
      listed.find((hook) => hook.url === url)
    );
  }

  async function place(
    token: string,
    target: string,
    events: string[],
    stored: StoredHook | undefined,
    spec: { url: string; secret: string },
    may: (creating?: string) => Promise<void>,
  ): Promise<StoredHook> {
    /**
     * `at`: where GitHub may hold it now, when that is known better than what was stored. A
     * refusal keeps what the token lacks, which the connection's row shows.
     */
    const failed = (
      refusal: { error: ConnectionHookError; need?: ConnectionHookNeed },
      at?: { id?: number; url: string },
    ): StoredHook => {
      const id = at?.id ?? stored?.id;
      return {
        target,
        ...(id != null && { id }),
        url: at?.url ?? stored?.url ?? spec.url,
        events,
        status: 'failed',
        error: refusal.error,
        ...(refusal.need != null && { need: refusal.need }),
      };
    };
    const listed = await ask(() => client.hooks(token, target));
    if (!listed.ok) return failed(listed);
    const found = ours(listed.value, stored, spec.url);
    if (found) {
      // Asked to match every time it is found by address alone: its secret may be an old one.
      // Also when it posts elsewhere: the deployment's address changed since it was made.
      if (
        !same(found.events, events) ||
        stored?.id !== found.id ||
        found.url !== spec.url ||
        !found.active
      ) {
        await may();
        const updated = await ask(() =>
          client.update(token, target, found.id, { ...spec, events }),
        );
        if (!updated.ok) return failed(updated, { id: found.id, url: found.url });
      }
      return { target, id: found.id, url: spec.url, events, status: 'active' };
    }
    await may(target);
    const made = await ask(() => client.create(token, target, { ...spec, events }));
    // A create whose answer was lost may still have made it, at this address.
    if (!made.ok) return failed(made, { url: spec.url });
    return { target, id: made.value, url: spec.url, events, status: 'active' };
  }

  /**
   * Brings one connection's webhooks in line with the revision wanted when it starts, or removes a
   * connection being removed. A disconnect may overlap the leader's reconcile job.
   * every step is idempotent (a webhook is found by its address before one is made, and one
   * already gone is deleted), and the revision is marked applied by compare-and-set, so a change
   * asked for meanwhile is simply applied on the next pass, and a pass a new leader repeats does
   * no harm. `true` when every webhook is in place, or the connection is gone.
   */
  async function reconcile(
    id: string,
    guard: () => Promise<boolean> = async () => true,
    graceMs = 0,
    confirmRemoval = false,
  ): Promise<boolean> {
    const held = await store.held(id);
    const may = async (creating?: string) => {
      if (!(await guard())) throw new ReconcileStopped();
      if (
        held != null &&
        (creating != null || held.connection.integration != null) &&
        !held.connection.removing &&
        store.canChangeHooks &&
        !(await store.canChangeHooks(id, creating))
      )
        throw new ReconcileStopped();
    };
    if (held == null) {
      return true;
    }
    if (held.connection.removing === true) {
      // A disconnect or a queued job can race another sweep after pending() ran.
      if (held.removedAt != null && Date.now() < held.removedAt.getTime() + graceMs) {
        return true;
      }
      if (!held.token) {
        await may();
        if (confirmRemoval && held.hooks.length > 0) return false;
        await store.finish(held.connection, held.hooks.length);
        return true;
      }
      return remove(held, may, confirmRemoval);
    }
    if (held.connection.status !== 'active') {
      return true;
    }
    const [subscriptions, watched] = await Promise.all([
      store.wanted(held.connection),
      store.watched(held.connection),
    ]);
    const wanted = withWatched(wantedHooks(subscriptions), watched);
    const spec = { url: store.ingress(id), secret: held.secret };
    const stored = new Map(held.hooks.map((hook) => [hook.target, hook]));
    // A target about to get a webhook is recorded first, so one GitHub makes is always findable
    // (by its address) even if this pass stops before it saves what it did.
    const added = [...wanted]
      .filter(([target]) => !stored.has(target))
      .map(
        ([target, events]): StoredHook => ({ target, url: spec.url, events, status: 'pending' }),
      );
    if (added.length > 0) {
      await store.settle(id, [...held.hooks, ...added], -1);
    }
    const next: StoredHook[] = [];
    for (const [target, events] of wanted) {
      next.push(await place(held.token, target, events, stored.get(target), spec, may));
    }
    for (const hook of held.hooks) {
      if (wanted.has(hook.target)) continue;
      // One whose id was never learned, as when GitHub made it but its answer was lost, is found
      // by its address before it is let go.
      let found = hook.id;
      if (found == null) {
        const listed = await ask(() => client.hooks(held.token, hook.target));
        if (!listed.ok) {
          if (listed.error === 'unavailable' || listed.error === 'limited') {
            next.push({ ...hook, status: 'failed', error: listed.error });
          }
          continue;
        }
        found = ours(listed.value, hook, spec.url)?.id;
        if (found == null) continue;
      }
      const target = found;
      await may();
      const removed = await ask(() => client.remove(held.token, hook.target, target));
      // Kept to be removed on a later pass when GitHub could not be asked; dropped otherwise,
      // since a token that may not remove it cannot be made to.
      if (!removed.ok && (removed.error === 'unavailable' || removed.error === 'limited')) {
        next.push({ ...hook, status: 'failed', error: removed.error });
      }
    }
    // A webhook GitHub could not be asked about yet leaves the revision unapplied, so the next
    // pass tries again; a refusal is applied as recorded until the subscriptions change.
    const transient = next.some(
      (hook) =>
        hook.status === 'failed' && (hook.error === 'unavailable' || hook.error === 'limited'),
    );
    await store.settle(id, next, transient ? -1 : held.revision);
    return next.every((hook) => hook.status === 'active');
  }

  /**
   * Leaves a connection for a later pass, behind the others: its webhooks are kept as they are
   * and its turn moves to the back, so one that keeps failing cannot hold up the rest.
   */
  async function retryLater(held: HeldToken): Promise<false> {
    await store.settle(held.connection.id, held.hooks, -1);
    return false;
  }

  /**
   * Removes a withdrawn connection in two phases. Each pass deletes every webhook found for it,
   * by stored id or by its address on every target it ever recorded. A pass that deleted any, or
   * the first one, keeps the record as a tombstone, swept again only after a grace period longer
   * than any request a pass still in flight could be making; the record and its access entries
   * go only once a sweep finds nothing. So a webhook a pass made after the removal began is found
   * by the next sweep. While GitHub cannot be asked, the removal waits for a later pass.
   */
  async function remove(
    held: HeldToken,
    may: () => Promise<void>,
    confirmRemoval: boolean,
  ): Promise<boolean> {
    const url = store.ingress(held.connection.id);
    let deleted = false;
    let incomplete = false;
    for (const hook of held.hooks) {
      await may();
      const listed = await ask(() => client.hooks(held.token, hook.target));
      if (
        !listed.ok &&
        (confirmRemoval || listed.error === 'unavailable' || listed.error === 'limited')
      ) {
        incomplete = true;
        continue;
      }
      const found = listed.ok ? ours(listed.value, hook, url) : undefined;
      if (found == null) continue;
      await may();
      const removed = await ask(() => client.remove(held.token, hook.target, found.id));
      if (
        !removed.ok &&
        (confirmRemoval || removed.error === 'unavailable' || removed.error === 'limited')
      ) {
        incomplete = true;
        continue;
      }
      deleted = true;
    }
    if (incomplete) return retryLater(held);
    if (deleted || held.removedAt == null) {
      await store.tombstone(held.connection.id);
      return true;
    }
    await store.finish(held.connection);
    return true;
  }

  async function check(id: string, targets: readonly string[], writers = true): Promise<HookCheck> {
    const held = await store.held(id);
    if (held == null || held.connection.removing === true) return 'gone';
    for (const target of targets) {
      const read = readTarget(target);
      if (read == null) return { code: 'missing', target };
      // Whether the token may manage a target's webhooks is asked of the webhooks themselves:
      // listing them needs what managing them needs (a fine-grained token's Webhooks permission,
      // or a classic token's `admin:repo_hook` / `admin:org_hook`). A repository's own
      // `permissions.admin` is a different grant, Administration, which a token scoped to
      // webhooks does not hold. A token that may read but not write them is told when its
      // webhook is made, as that webhook's `forbidden`.
      const listed = await ask(() => client.hooks(held.token, target));
      if (listed.ok) {
        // Hook administration alone says nothing about reading a private repository's
        // collaborators. Ask the same endpoint delivery uses, without granting anybody write.
        if (writers && read.name != null) {
          const access = await ask(() =>
            client.writes(held.token, target, held.connection.account.name),
          );
          if (!access.ok) {
            if (access.error === 'missing' || access.error === 'forbidden') return 'private_access';
            return 'unavailable';
          }
        }
        continue;
      }
      if (listed.error === 'unavailable' || listed.error === 'limited') return 'unavailable';
      const need = listed.need != null ? { need: listed.need } : {};
      // GitHub answers 404 both for no such repository and for webhooks the token may not see.
      if (listed.error === 'missing' && read.name != null) {
        const repo = await ask(() => client.repository(held.token, target));
        if (repo.ok) return { code: 'forbidden', target, ...need };
        if (repo.error === 'unavailable' || repo.error === 'limited') return 'unavailable';
        return { code: repo.error, target };
      }
      return { code: listed.error, target, ...need };
    }
    return 'ok';
  }

  return {
    async account(token) {
      const reply = await client.account(token);
      return reply.ok
        ? { ok: true, value: { id: reply.value.id, name: reply.value.login } }
        : reply;
    },
    targets: targetsOf,
    check,
    reconcile,
  };
}
