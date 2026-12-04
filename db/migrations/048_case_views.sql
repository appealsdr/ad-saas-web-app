-- 048_case_views.sql
-- Saved views for the Cases tab. A view is a named filter + column set + default layout.
-- "personal" views are visible only to their creator; "shared" views to everyone in the account.
-- The standard views (Open, Closed) are built into the app and are not stored here.
--
-- record_types : Salesforce RecordType.Name values (empty = any)
-- statuses     : status groups open | in_progress | waiting | resolved (empty = any)
-- columns      : table column ids, in display order (validated by the app)
CREATE TABLE IF NOT EXISTS case_views (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  scope         TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'shared')),
  record_types  TEXT[] NOT NULL DEFAULT '{}',
  statuses      TEXT[] NOT NULL DEFAULT '{}',
  columns       TEXT[] NOT NULL DEFAULT '{}',
  layout        TEXT NOT NULL DEFAULT 'table' CHECK (layout IN ('table', 'split')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_case_views_account ON case_views (account_id, scope, created_at);
CREATE INDEX IF NOT EXISTS idx_case_views_creator ON case_views (created_by);
