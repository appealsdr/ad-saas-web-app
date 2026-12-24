-- 055: track how an SP-API issue reached Salesforce (admin-only monitor data).
--
-- An admin reviews an issue and syncs it; after that the monitor keeps the
-- Case's Amazon section current. These columns remember who synced it, what
-- was last sent (a hash, so an unchanged issue sends nothing) and when.
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_sync_origin   TEXT CHECK (sf_sync_origin IN ('admin', 'auto'));
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_synced_by     TEXT;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_synced_at     TIMESTAMPTZ;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_last_hash     TEXT;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_last_sent_at  TIMESTAMPTZ;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_update_error  TEXT;

CREATE INDEX IF NOT EXISTS idx_spapi_findings_admin_synced
  ON spapi_issue_findings (store_id) WHERE sf_sync_origin = 'admin' AND sfdc_case_id IS NOT NULL;
