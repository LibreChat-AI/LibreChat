-- Apply after search.sql as the provisioning owner, not the runtime role.
CREATE TABLE librechat_protected_search.owners (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  due_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX ON librechat_protected_search.owners (due_at, tenant_id, user_id);
GRANT USAGE ON SCHEMA librechat_protected_search TO librechat_search_runtime;
GRANT SELECT, INSERT, DELETE ON librechat_protected_search.documents TO librechat_search_runtime;
GRANT SELECT, INSERT, UPDATE ON librechat_protected_search.owners TO librechat_search_runtime;
