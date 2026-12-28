import { logger } from '@librechat/data-schemas';
import type { AgentEventProvider } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AppConfigUserLike, GetAppConfigOptions } from '~/app/service';
import type { EventConfig, EventSettings } from './settings';
import type { PullRequestUserToken } from '~/pulls/handler';
import type { Reply, Seen, Sought } from './provider';
import type { Providers } from './providers';
import {
  pullRequestIntegration,
  resolvePullRequestHost,
  resolvePullRequestOAuth,
  isPullRequestFeatureActive,
  resolvePullRequestProvider,
} from '~/pulls/settings';
import { readPullRequestSettings } from '~/pulls/handler';
import { eventSettings, sightTtlMs } from './settings';
import { getSafeErrorMetadata } from '~/utils/errors';
import { RefreshNeeded } from '~/pulls/oauth';
import { ProviderError } from './provider';
import { describe } from './providers';

/** Whose access is asked about. */
export type Person = AppConfigUserLike & { id: string };

/**
 * Why a person's own access to an item could not be confirmed:
 * - `unset`: this deployment does not let people connect their account at the provider.
 * - `unlinked`: it does, and this person has not, or their sign-in has ended.
 * - `hidden`: their account may not see the item, or there is none.
 * - `unavailable`: the provider could not be asked; trying again later may work.
 */
export type Unseen = 'unset' | 'unlinked' | 'hidden' | 'unavailable';

export type Sight =
  | { ok: true; value: Seen }
  | { ok: false; error: { code: Unseen; recovery?: 'refresh' | 'reconnect' } };

/** A person's own sign-in at a provider. */
export interface Account {
  token: string;
  /** Marks the token refused, so the next read refreshes it or finds no sign-in. */
  reject: () => Promise<void>;
}

/** Reads a person's account at one provider. Rejects when it cannot be known now. */
export type Accounts = (
  person: Person,
  settings: EventSettings,
  preview?: boolean,
) => Promise<Account | 'unset' | 'unlinked'>;

type GetAppConfig = (options: GetAppConfigOptions) => Promise<AppConfig>;

export interface PeopleDeps {
  /** The deployment's config; events are read from the base config alone. */
  getAppConfig: GetAppConfig;
  env: Record<string, string | undefined>;
  providers: Pick<Providers, 'get'>;
  /** How each provider's people sign in. A provider left out has nobody to ask as. */
  accounts: Partial<Record<AgentEventProvider, Accounts>>;
  /** What a person's config depends on, by their id; `null` when they are gone. */
  person: (id: string) => Promise<AppConfigUserLike | null>;
  now?: () => number;
}

/** What a provider shows a person themselves, asked with their own sign-in and never the app's. */
export interface People {
  /** The item as the person sees it now. */
  see: (
    person: Person,
    provider: AgentEventProvider,
    target: Sought,
    preview?: boolean,
  ) => Promise<Sight>;
  /** Whether the person has an account to be asked as, without asking the provider. */
  linked: (
    person: Person,
    provider: AgentEventProvider,
  ) => Promise<'linked' | Exclude<Unseen, 'hidden'>>;
  /**
   * Whether the person may still see an item, for each event about it. A yes is reused for
   * `events.watch.accessTtlSeconds`; a refusal or an outage is asked about again.
   */
  allowed: (userId: string, item: string) => Promise<{ ok: true } | { ok: false; code: Unseen }>;
}

/** Answers reused at most; the oldest is dropped first. */
const CAPACITY = 10_000;

const refused = (code: Unseen): Sight => ({ ok: false, error: { code } });

export function createPeople(deps: PeopleDeps): People {
  const now = deps.now ?? Date.now;
  const held = new Map<string, number>();
  const asking = new Map<string, Promise<Sight>>();

  const configured = async (): Promise<Partial<EventConfig> | undefined> =>
    (await deps.getAppConfig({ baseOnly: true })).endpoints?.agents?.events;

  /** `look` for a person known by id alone. */
  async function lookAs(
    userId: string,
    provider: AgentEventProvider,
    item: string,
    settings: EventSettings,
  ): Promise<Sight> {
    const person = await deps.person(userId);
    if (person == null) return refused('unlinked');
    return look({ ...person, id: userId }, provider, { item }, settings);
  }

  async function look(
    person: Person,
    provider: AgentEventProvider,
    target: Sought,
    settings: EventSettings | null,
    preview?: boolean,
  ): Promise<Sight> {
    const accounts = deps.accounts[provider];
    const source = settings && deps.providers.get(provider, settings);
    if (settings == null || accounts == null || source?.see == null) return refused('unset');
    // A second try follows a token the provider refused: it may only have to be refreshed.
    for (let attempt = 0; attempt < 2; attempt++) {
      let account: Awaited<ReturnType<Accounts>>;
      let seen: Reply<Seen>;
      try {
        account = await accounts(person, settings, preview);
        if (typeof account === 'string') return refused(account);
        seen = await source.see(account.token, target);
        if (seen.ok) return seen;
        if (seen.error.code === 'credential') {
          if (preview) {
            return { ok: false, error: { code: 'unlinked', recovery: 'reconnect' } };
          }
          await account.reject();
        }
      } catch (error) {
        if (preview && error instanceof RefreshNeeded) {
          return { ok: false, error: { code: 'unavailable', recovery: 'refresh' } };
        }
        logger.warn('[events] A person could not be asked about at a provider', {
          provider,
          ...(error instanceof ProviderError ? { code: error.code } : getSafeErrorMetadata(error)),
        });
        return refused('unavailable');
      }
      if (seen.error.code === 'limited') return refused('unavailable');
      if (seen.error.code !== 'credential') return refused('hidden');
    }
    return refused('unlinked');
  }

  function keep(key: string, ttlMs: number): void {
    if (ttlMs <= 0) return;
    held.delete(key);
    if (held.size >= CAPACITY) {
      const oldest = held.keys().next();
      if (!oldest.done) held.delete(oldest.value);
    }
    held.set(key, now() + ttlMs);
  }

  return {
    async see(person, provider, target, preview) {
      return look(person, provider, target, eventSettings(await configured(), deps.env), preview);
    },
    async linked(person, provider) {
      const settings = eventSettings(await configured(), deps.env);
      const accounts = deps.accounts[provider];
      if (settings == null || accounts == null) return 'unset';
      try {
        const account = await accounts(person, settings);
        return typeof account === 'string' ? account : 'linked';
      } catch (error) {
        logger.warn('[events] A person’s account could not be read', getSafeErrorMetadata(error));
        return 'unavailable';
      }
    },
    async allowed(userId, item) {
      const key = `${userId}\n${item}`;
      const until = held.get(key);
      if (until != null && until > now()) return { ok: true };
      held.delete(key);
      const config = await configured();
      const settings = eventSettings(config, deps.env);
      const provider = settings && describe(item.split(':', 1)[0])?.name;
      if (settings == null || provider == null) return { ok: false, code: 'unset' };
      let question = asking.get(key);
      if (question == null) {
        question = lookAs(userId, provider, item, settings).finally(() => asking.delete(key));
        asking.set(key, question);
      }
      const sight = await question;
      if (!sight.ok) return { ok: false, code: sight.error.code };
      keep(key, sightTtlMs(config));
      return { ok: true };
    },
  };
}

/**
 * A person's GitHub account, connected in this deployment for pull requests: their default
 * GitHub integration account, or the pull request sign-in from before there were any. It counts
 * only when people sign in to the host the events come from, so a token is sent nowhere else.
 */
export function createGitHubAccounts(deps: {
  getAppConfig: GetAppConfig;
  env: Record<string, string | undefined>;
  token: PullRequestUserToken;
}): Accounts {
  const { env, token } = deps;
  return async (person, { github }, preview) => {
    const settings = await readPullRequestSettings(deps.getAppConfig, person);
    if (
      github == null ||
      settings == null ||
      !isPullRequestFeatureActive(settings, env) ||
      resolvePullRequestProvider(settings.provider) !== 'github' ||
      resolvePullRequestHost(settings.host) !== github.host ||
      (pullRequestIntegration(settings, env) == null &&
        resolvePullRequestOAuth(settings, env) == null)
    ) {
      return 'unset';
    }
    const held = await token(person.id, settings, preview);
    if (held == null) return 'unlinked';
    return { token: held, reject: async () => token.reject?.(person.id, settings, held) };
  };
}
