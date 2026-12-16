import type { PostgresDatabase, SqlExecutor } from './pool';

type Owner = Readonly<{ tenantId: string; userId: string }>;
type Key = Readonly<{ conversationId: string; messageId: string }>;
type Hit = Owner & Key & Readonly<{ writeId: string }>;
type Entry = Hit & Readonly<{ text: string; expiresAt: number | null }>;

export interface PostgresSearchStore {
  replace(
    owner: Owner,
    keys: readonly Key[] | null,
    produce: () => AsyncIterable<Entry>,
  ): Promise<void>;
  rank(owner: Owner, query: string, limit: number): Promise<Hit[]>;
  prune(owner: Owner): Promise<void>;
}

const table = 'librechat_protected_search.documents';
const scope = 'tenant_id = $1 AND user_id = $2';
const expired = 'expires_at <= statement_timestamp()';
const batchSize = 128;
const keyOf = ({ conversationId, messageId }: Key) => JSON.stringify([conversationId, messageId]);

export function createPostgresSearchStore(db: PostgresDatabase): PostgresSearchStore {
  function scoped<T>(owner: Owner, work: (sql: SqlExecutor, ids: string[]) => Promise<T>) {
    const ids = [owner.tenantId, owner.userId];
    return db.transaction(async (sql) => {
      await sql.query(
        `SELECT set_config('librechat.search_tenant', $1, true),
                set_config('librechat.search_user', $2, true)`,
        ids,
      );
      return work(sql, ids);
    });
  }

  async function insert(sql: SqlExecutor, ids: string[], entries: Entry[]): Promise<void> {
    await sql.query(
      `INSERT INTO ${table} (tenant_id, user_id, conversation_id, message_id, write_id, expires_at, terms)
       SELECT $1, $2, entry."conversationId", entry."messageId", entry."writeId", deadline,
              to_tsvector('simple', entry.body)
       FROM jsonb_to_recordset($3::jsonb) AS entry(
         "conversationId" text, "messageId" text, "writeId" text, "expiresAt" bigint, body text
       )
       CROSS JOIN LATERAL (SELECT to_timestamp(entry."expiresAt" / 1000.0) AS deadline) AS expiry
       WHERE deadline IS NULL OR deadline > statement_timestamp()`,
      [
        ...ids,
        JSON.stringify(
          entries.map(({ conversationId, messageId, writeId, expiresAt, text }) => ({
            conversationId,
            messageId,
            writeId,
            expiresAt,
            body: text,
          })),
        ),
      ],
    );
  }

  // Separate advisory-lock namespace from the experimental chat_search projector.
  const lock = (sql: SqlExecutor, ids: string[]) =>
    sql.query('SELECT pg_advisory_xact_lock(20371401, hashtext($1))', [JSON.stringify(ids)]);

  const prune = (sql: SqlExecutor, ids: string[]) =>
    sql.query(`DELETE FROM ${table} WHERE ${scope} AND ${expired}`, ids);

  return {
    async replace(owner, keys, produce) {
      if (keys?.length === 0) return;
      await scoped(owner, async (sql, ids) => {
        await lock(sql, ids);
        const wanted = keys == null ? null : new Set(keys.map(keyOf));
        if (keys == null) {
          await sql.query(`DELETE FROM ${table} WHERE ${scope}`, ids);
        } else {
          await sql.query(
            `DELETE FROM ${table} WHERE ${scope} AND (conversation_id, message_id) IN (
              SELECT "conversationId", "messageId" FROM jsonb_to_recordset($3::jsonb)
                AS selected("conversationId" text, "messageId" text)
            )`,
            [
              ...ids,
              JSON.stringify(
                keys.map(({ conversationId, messageId }) => ({ conversationId, messageId })),
              ),
            ],
          );
        }
        const batch: Entry[] = [];
        for await (const entry of produce()) {
          if (
            entry.tenantId !== owner.tenantId ||
            entry.userId !== owner.userId ||
            (wanted != null && !wanted.has(keyOf(entry)))
          ) {
            throw new Error('Invalid protected search projection scope');
          }
          batch.push(entry);
          if (batch.length < batchSize) continue;
          await insert(sql, ids, batch);
          batch.length = 0;
        }
        if (batch.length) await insert(sql, ids, batch);
        await prune(sql, ids);
      });
    },
    rank(owner, query, limit) {
      return scoped(owner, async (sql, ids) => {
        const result = await sql.query<Hit>(
          `SELECT tenant_id AS "tenantId", user_id AS "userId", conversation_id AS "conversationId",
                  message_id AS "messageId", write_id AS "writeId"
           FROM ${table} CROSS JOIN plainto_tsquery('simple', $3) AS search(query)
           WHERE ${scope} AND (expires_at IS NULL OR NOT (${expired})) AND terms @@ query
           ORDER BY ts_rank(terms, query) DESC, conversation_id, message_id LIMIT $4`,
          [...ids, query, limit],
        );
        return result.rows;
      });
    },
    async prune(owner) {
      await scoped(owner, async (sql, ids) => {
        await lock(sql, ids);
        await prune(sql, ids);
      });
    },
  };
}
