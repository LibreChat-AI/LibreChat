import type { PostgresDatabase } from './pool';

type Owner = Readonly<{ tenantId: string; userId: string }>;

export interface PostgresSearchOwners {
  assertReady(): Promise<void>;
  enroll(owner: Owner): Promise<void>;
  claim(limit: number, retryMs: number): Promise<Owner[]>;
}

export function createPostgresSearchOwners(db: PostgresDatabase): PostgresSearchOwners {
  return {
    async assertReady() {
      const { rows } = await db.query<{ ready: boolean }>(`
        SELECT coalesce((
          SELECT current_user = 'librechat_search_runtime' AND current_user = session_user
            AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role.oid)
            AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
            AND NOT has_schema_privilege(current_user, 'librechat_protected_search', 'CREATE')
            AND docs.relowner <> role.oid AND owners.relowner <> role.oid
            AND docs.relrowsecurity AND docs.relforcerowsecurity
            AND has_table_privilege(current_user, docs.oid, 'SELECT')
            AND has_table_privilege(current_user, docs.oid, 'INSERT')
            AND has_table_privilege(current_user, docs.oid, 'DELETE')
            AND NOT has_table_privilege(current_user, docs.oid, 'UPDATE,TRUNCATE,TRIGGER,REFERENCES')
            AND has_table_privilege(current_user, owners.oid, 'SELECT')
            AND has_table_privilege(current_user, owners.oid, 'INSERT')
            AND has_table_privilege(current_user, owners.oid, 'UPDATE')
            AND NOT has_table_privilege(current_user, owners.oid, 'DELETE,TRUNCATE,TRIGGER,REFERENCES')
            AND (SELECT count(*) FROM pg_policy WHERE polrelid = docs.oid) = 1
            AND EXISTS (
              SELECT 1 FROM pg_policy WHERE polrelid = docs.oid AND polname = 'owner_scope'
                AND polcmd = '*' AND polroles = ARRAY[0::oid] AND polwithcheck IS NULL
                AND pg_get_expr(polqual, polrelid) =
                  $policy$((tenant_id = NULLIF(current_setting('librechat.search_tenant'::text, true), ''::text)) AND (user_id = NULLIF(current_setting('librechat.search_user'::text, true), ''::text)))$policy$
            )
          FROM pg_roles AS role
          JOIN pg_class AS docs ON docs.oid = 'librechat_protected_search.documents'::regclass
          JOIN pg_class AS owners ON owners.oid = 'librechat_protected_search.owners'::regclass
          WHERE role.rolname = current_user
        ), false) AS ready`);
      if (rows[0]?.ready !== true) throw new Error('Protected search storage is not ready');
    },
    async enroll({ tenantId, userId }) {
      await db.query(
        `INSERT INTO librechat_protected_search.owners (tenant_id, user_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [tenantId, userId],
      );
    },
    async claim(limit, retryMs) {
      const result = await db.query<Owner>(
        `WITH due AS (
           SELECT tenant_id, user_id FROM librechat_protected_search.owners
           WHERE due_at <= statement_timestamp() ORDER BY due_at, tenant_id, user_id
           LIMIT $1 FOR UPDATE SKIP LOCKED
         )
         UPDATE librechat_protected_search.owners AS owners
         SET due_at = statement_timestamp() + $2::bigint * interval '1 millisecond'
         FROM due WHERE owners.tenant_id = due.tenant_id AND owners.user_id = due.user_id
         RETURNING owners.tenant_id AS "tenantId", owners.user_id AS "userId"`,
        [limit, retryMs],
      );
      return result.rows;
    },
  };
}
