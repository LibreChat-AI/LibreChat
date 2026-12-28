import type {
  AgentEventType,
  AgentEventProvider,
  ProviderDescriptor,
} from 'librechat-data-provider';
import type { EventConfig, Provider, Watching, Source, SourceDeps, Env } from './provider';
import type { WebhookSettings } from './webhook/settings';
import type { LinearSettings } from './linear/settings';
import type { GitHubSettings } from './github/settings';
import type { Entry } from './occurrence';
import { webhook } from './webhook/provider';
import { github } from './github/provider';
import { linear } from './linear/provider';

/** Each listed provider's block of the events config, once resolved. */
export interface ProviderSettings {
  github: GitHubSettings;
  webhook: WebhookSettings;
  linear: LinearSettings;
}

/** Providers by the path segment their deliveries are posted to; `M` maps each to its settings. */
export type Listed<M> = { readonly [K in keyof M]: Provider<M[K]> };

/** Each provider's settings as a deployment resolved them; `null` where they do not resolve. */
export type Resolved<M = ProviderSettings> = { readonly [K in keyof M]: M[K] | null };

/** What the code knows of a provider that does not depend on how a deployment configured it. */
export type Described = Omit<Provider, 'reference' | 'settings' | 'key' | 'open'>;

/** The API registers Events capabilities, without importing gateway implementations. */
const descriptors = {
  github: { name: 'github', events: github },
  linear: { name: 'linear', events: linear },
  webhook: { name: 'webhook', events: webhook },
} satisfies {
  [K in keyof ProviderSettings]: ProviderDescriptor<K, Provider<ProviderSettings[K]>> & {
    events: Provider<ProviderSettings[K]>;
  };
};

const events = {
  github: descriptors.github.events,
  linear: descriptors.linear.events,
  webhook: descriptors.webhook.events,
};
export const providers: Listed<ProviderSettings> = events;

/**
 * The fixed list of events an agent can be subscribed to, by stored id: every provider's own
 * list, together. The compiler holds it to every stored type, so one no provider lists does
 * not build.
 */
export const entries: Readonly<Record<AgentEventType, Entry>> = {
  ...events.github.entries,
  ...events.webhook.entries,
  ...events.linear.entries,
};

function has<M>(listed: Listed<M>, name: PropertyKey): name is keyof M {
  return Object.prototype.hasOwnProperty.call(listed, name);
}

/** A listed provider by name, or `undefined`. */
export function describe(name: string): Described | undefined {
  return has(providers, name) ? providers[name] : undefined;
}

/** Resolves every listed provider's block of `endpoints.agents.events` against the environment. */
export function resolveProviders(config: Partial<EventConfig>, env: Env): Resolved {
  return {
    github: providers.github.settings(config, env),
    webhook: providers.webhook.settings(config, env),
    linear: providers.linear.settings(config, env),
  };
}

/** The providers a deployment can ask, each opened with the settings that resolved for it. */
export interface Providers<M = ProviderSettings> {
  /** Every listed provider, configured or not, in the order they are listed. */
  all: readonly Described[];
  /** A provider by name, whether or not this deployment configured it; `undefined` if none. */
  describe(name: string): Described | undefined;
  /**
   * The provider of that name as these settings configure it. `null` when its settings did not
   * resolve, and `undefined` when no provider has the name.
   */
  get(name: string, resolved: Resolved<M>): Source | null | undefined;
  /** Every provider these settings configure, in the order they are listed. */
  list(resolved: Resolved<M>): Array<{ provider: Described; source: Source }>;
  /**
   * Reads what a person or an agent wrote as an item a conversation can follow, by the first
   * provider that takes it; `null` when none does. `watch` is absent while that provider is
   * not configured, so the item reads but nothing can be followed. `by` is
   * `reference`, what the `watch` tool takes, unless it says `followable`, what `subscribe`
   * takes.
   */
  refer(input: string, resolved: Resolved<M>, by?: Reading): Referred | null;
}

/** Which of a provider's two readings of an item is used. */
export type Reading = 'reference' | 'followable';

/** An item a person or an agent named, and the means to follow it when there is one. */
export interface Referred {
  /** The item the one way it is shown and matched, such as `owner/name#123`. */
  reference: string;
  /** The provider that read it. */
  provider: AgentEventProvider;
  watch?: Watching;
}

/**
 * Opens the providers of `listed` for one holder. A provider's source is kept while its
 * settings stay the same, so its client's tokens and whatever it remembers are reused, and is
 * opened again when they change. Nothing is asked of a provider here.
 */
export function openProviders<M>(listed: Listed<M>, deps: SourceDeps): Providers<M> {
  const held = new Map<keyof M, { key: string; source: Source }>();

  function open<K extends keyof M>(name: K, resolved: Resolved<M>): Source | null {
    const provider = listed[name];
    const settings = resolved[name];
    if (settings == null) {
      return null;
    }
    const key = provider.key(settings);
    const kept = held.get(name);
    if (kept?.key === key) {
      return kept.source;
    }
    const source = provider.open(settings, deps);
    held.set(name, { key, source });
    return source;
  }

  function refer<K extends keyof M>(
    name: K,
    input: string,
    resolved: Resolved<M>,
    by: Reading,
  ): Referred | null {
    const provider = listed[name];
    const reference = provider[by]?.(input, resolved[name]) ?? null;
    if (reference == null) {
      return null;
    }
    const watch = open(name, resolved)?.watch;
    return { reference, provider: provider.name, ...(watch && { watch }) };
  }

  const all: Described[] = [];
  for (const name of Object.keys(listed)) {
    if (has(listed, name)) all.push(listed[name]);
  }

  return {
    all,
    describe: (name) => (has(listed, name) ? listed[name] : undefined),
    get: (name, resolved) => (has(listed, name) ? open(name, resolved) : undefined),
    list(resolved) {
      const found: Array<{ provider: Described; source: Source }> = [];
      for (const name of Object.keys(listed)) {
        if (!has(listed, name)) continue;
        const source = open(name, resolved);
        if (source != null) found.push({ provider: listed[name], source });
      }
      return found;
    },
    refer(input, resolved, by = 'reference') {
      for (const name of Object.keys(listed)) {
        const referred = has(listed, name) ? refer(name, input, resolved, by) : null;
        if (referred != null) return referred;
      }
      return null;
    },
  };
}

/** The listed providers, opened for one holder. See `openProviders`. */
export function createProviders(deps: SourceDeps): Providers {
  return openProviders(providers, deps);
}
