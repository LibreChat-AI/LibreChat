-- Provision explicitly in the target database. Grant the runtime role schema USAGE and
-- table SELECT/INSERT/UPDATE/DELETE only; it must not own the schema or bypass RLS.
CREATE SCHEMA librechat_protected_search;
CREATE TABLE librechat_protected_search.documents (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  conversation_id text NOT NULL,
  message_id text NOT NULL,
  write_id text NOT NULL,
  expires_at timestamptz,
  terms tsvector NOT NULL,
  PRIMARY KEY (tenant_id, user_id, conversation_id, message_id)
);
CREATE INDEX ON librechat_protected_search.documents USING gin (terms);
CREATE INDEX ON librechat_protected_search.documents (tenant_id, user_id, expires_at)
  WHERE expires_at IS NOT NULL;
ALTER TABLE librechat_protected_search.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE librechat_protected_search.documents FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_scope ON librechat_protected_search.documents
  USING (tenant_id = nullif(current_setting('librechat.search_tenant', true), '')
    AND user_id = nullif(current_setting('librechat.search_user', true), ''));
