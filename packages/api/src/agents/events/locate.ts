import type { Connection, Subscription } from 'librechat-data-provider';
import type { Referred } from './providers';
import type { Followed } from './provider';
import { ProviderError } from './provider';

export interface LocateQuestion {
  /** The item as a person or an agent named it. */
  item: string;
  /** Whose subscriptions may follow it. Without an agent the item is only read. */
  agentId?: string;
}

/** The item, and the first subscription whose connection receives its events. */
export type Located =
  | {
      ok: true;
      /** The item the one way it is shown and matched. */
      reference: string;
      through?: Followed & { subscription: string; connection: string };
    }
  | { ok: false; reason: 'invalid' | 'not_accessible' | 'unavailable' };

export interface LocateDeps {
  /** The owner's subscriptions on the agent that allow watching, already filtered. */
  subscriptions: readonly Subscription[];
  /** A connection of the caller's tenant by id, or `null`. */
  connection: (id: string) => Promise<Pick<Connection, 'id' | 'status' | 'installation'> | null>;
  /**
   * Reads what was given as a pull request, by the provider that takes it: `null` when it is
   * not one, and without the means to follow it while that provider is not configured.
   */
  refer: (input: string) => Promise<Referred | null>;
}

/** Reads which item is meant, without asking its provider. */
export async function readItem(
  { refer }: Pick<LocateDeps, 'refer'>,
  input: string,
): Promise<Located> {
  const referred = await refer(input);
  if (referred == null) return { ok: false, reason: 'invalid' };
  return { ok: true, reference: referred.reference };
}

/** Finds the first subscription whose connection's installation holds the item. */
export async function locateItem(deps: LocateDeps, input: string): Promise<Located> {
  const referred = await deps.refer(input);
  if (referred == null) return { ok: false, reason: 'invalid' };
  const { reference, watch } = referred;
  if (watch == null) return { ok: false, reason: 'not_accessible' };
  const tried = new Set<string>();
  let outage = false;
  for (const { id: subscription, connection: id } of deps.subscriptions) {
    if (tried.has(id)) continue;
    tried.add(id);
    const connection = await deps.connection(id);
    if (connection?.status !== 'active') continue;
    let found;
    try {
      found = await watch.find(connection.installation, reference);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      outage = true;
      continue;
    }
    if (!found.ok) {
      if (found.error.code === 'limited') outage = true;
      continue;
    }
    const { item, label, url } = found.value;
    return {
      ok: true,
      reference,
      through: {
        subscription,
        connection: connection.id,
        item,
        label,
        ...(url != null && { url }),
      },
    };
  }
  return { ok: false, reason: outage ? 'unavailable' : 'not_accessible' };
}
