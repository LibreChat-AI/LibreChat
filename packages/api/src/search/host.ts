import { createPostgresSearchOwners, tenantStorage } from '@librechat/data-schemas';
import {
  DEFAULT_SEARCH_STARTUP_RETRY_MAX_MS,
  isForcedTemporaryRetention,
  messageFilterPiiSchema,
} from 'librechat-data-provider';
import type { AppConfig, PostgresDatabase, SearchSourceStorage } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { AppConfigUserLike, GetAppConfigOptions } from '../app/service';
import type { IndexedMessage } from './replacement';
import type { SearchOwner } from './projection';
import { runWithDetachedTelemetry } from '../protection/detached';
import { resolveStrictAppConfig } from '../app/service';
import { createMongoSearchCandidates } from './mongo';
import { createProtectedSearch } from './live';
import { isSearchOwner } from './projection';

type Config = NonNullable<TCustomConfig['protectedSearch']>;
type Account = Omit<AppConfigUserLike, 'id'> & {
  _id: { toString(): string };
  agentTriggerDeletionStartedAt?: Date | null;
};

type Result = Pick<IndexedMessage, 'messageId' | 'conversationId' | 'text'> & { title: string };

export interface SearchHost {
  readonly available: boolean;
  search(owner: SearchOwner, query: string, limit: number): Promise<Result[]>;
  close(): Promise<void>;
}

interface Options {
  config?: Config;
  open(): PostgresDatabase | undefined;
  storage: SearchSourceStorage;
  readTitles(owner: SearchOwner, ids: readonly string[]): Promise<Map<string, string>>;
  readOwner(owner: SearchOwner): Promise<Account | null>;
  readConfig(options: GetAppConfigOptions): Promise<AppConfig | undefined>;
  warn(): void;
}

export class ProtectedSearchUnavailable extends Error {
  constructor() {
    super('Protected search is unavailable');
  }
}

/** No DDL runs in the API process. Keyed, durable scheduling survives deleted Mongo owners. */
export async function startProtectedSearchHost(options: Options): Promise<SearchHost | undefined> {
  let current: SearchHost | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let closed = false;
  const ceiling = options.config?.startupRetryMaxMs ?? DEFAULT_SEARCH_STARTUP_RETRY_MAX_MS;
  let delay = Math.min(options.config?.intervalMs ?? 15_000, ceiling);

  async function initialize(): Promise<boolean> {
    let db: PostgresDatabase | undefined;
    try {
      db = options.open();
      if (!db) return false;
      const owners = createPostgresSearchOwners(db);
      await owners.assertReady();
      if (closed) {
        await db.close();
        return false;
      }
      current = startReadyHost(options, db, owners);
      return true;
    } catch {
      options.warn();
      await db?.close().catch(() => options.warn());
      if (!closed) {
        timer = setTimeout(() => {
          active = initialize().then(() => undefined);
        }, delay);
        timer.unref();
        delay = Math.min(delay * 2, ceiling);
      }
      return false;
    }
  }

  const ready = await initialize();
  if (!ready && !timer && options.config?.enabled !== true) return;
  return {
    get available() {
      return !closed && current?.available === true;
    },
    async search(owner, query, limit) {
      if (closed || !current) throw new ProtectedSearchUnavailable();
      return current.search(owner, query, limit);
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await active;
      await current?.close();
    },
  };
}

function startReadyHost(
  options: Options,
  db: PostgresDatabase,
  owners: ReturnType<typeof createPostgresSearchOwners>,
): SearchHost {
  const enabled = options.config?.enabled === true;
  const interval = options.config?.intervalMs ?? 15_000;
  const batch = options.config?.batchSize ?? 8;
  const search = createProtectedSearch({
    config: { enabled: true },
    db,
    candidates: createMongoSearchCandidates(options.storage),
    async resolvePolicy(owner) {
      if (!enabled) return;
      const account = await options.readOwner(owner);
      if (
        account?._id.toString() !== owner.userId ||
        account.tenantId !== owner.tenantId ||
        account.agentTriggerDeletionStartedAt != null
      )
        return;
      const config = await resolveStrictAppConfig(
        (params) => options.readConfig({ ...params, skipRuntimeAugmentation: true }),
        {
          id: owner.userId,
          tenantId: owner.tenantId,
          role: account.role,
          idOnTheSource: account.idOnTheSource ?? null,
        },
      );
      if (
        !config ||
        config.config.protectedSearch?.enabled !== true ||
        isForcedTemporaryRetention(config.interfaceConfig?.retentionMode)
      )
        return;
      const legacy = messageFilterPiiSchema.optional().safeParse(config.messageFilter?.pii);
      if (!legacy.success) return;
      return { filters: config.filters, legacyPii: legacy.data };
    },
  });
  if (!search) throw new ProtectedSearchUnavailable();

  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const run = () => {
    if (closed) return;
    active = runWithDetachedTelemetry(async () => {
      const due = await owners.claim(batch, interval * 2);
      for (const owner of due) {
        if (closed) break;
        try {
          await tenantStorage.run(owner, () => search.rebuild(owner));
        } catch {
          options.warn();
        }
      }
    }, 'search')
      .catch(() => options.warn())
      .finally(schedule);
  };
  function schedule() {
    if (closed) return;
    timer = setTimeout(run, interval);
    timer.unref();
  }
  schedule();
  return {
    available: enabled,
    async search(owner, query, limit) {
      if (!enabled || closed) throw new ProtectedSearchUnavailable();
      const context = tenantStorage.getStore();
      if (
        !isSearchOwner(owner) ||
        context?.tenantId !== owner.tenantId ||
        context.userId !== owner.userId
      ) {
        return [];
      }
      return runWithDetachedTelemetry(async () => {
        await owners.enroll(owner);
        const rows = await search.search(owner, query, limit);
        if (!rows.length) return [];
        const titles = await options.readTitles(owner, [
          ...new Set(rows.map((row) => row.conversationId)),
        ]);
        const results: Result[] = [];
        for (const { messageId, conversationId, text } of rows) {
          const title = titles.get(conversationId);
          if (title != null) results.push({ messageId, conversationId, text, title });
        }
        return results;
      }, 'search');
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await active;
      await db.close();
    },
  };
}
