-- 054: per-issue history for the SP-API monitor (admin-only; nothing here is customer visible).
--
-- spapi_issue_findings keeps the LATEST state of an issue and is updated in
-- place. This table keeps every change to it, append-only, with the reason
-- (which rule fired, observed value, threshold) and where the data came from,
-- so an admin can see why an issue exists and how it moved over time.
CREATE TABLE IF NOT EXISTS spapi_issue_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  finding_id   UUID NOT NULL REFERENCES spapi_issue_findings(id) ON DELETE CASCADE,
  store_id     UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  event_type   TEXT NOT NULL CHECK (event_type IN (
                 'detected', 'updated', 'severity_changed', 'escalated', 'evidence_added',
                 'resolved', 'reopened', 'suppressed', 'synced_to_sf', 'sf_update_sent', 'sf_error', 'enriched', 'note'
               )),
  actor        TEXT NOT NULL DEFAULT 'scan',       -- scan | manual | notification | admin:<name> | enrichment
  before       JSONB,                               -- only the fields that changed
  after        JSONB,
  reason       JSONB,                               -- { rule, detail, observed?, threshold? } — why this event happened
  source_ref   JSONB,                               -- { sources: [...], jobRunId?, ... } — where the data came from
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_spapi_issue_events_finding ON spapi_issue_events (finding_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_spapi_issue_events_store ON spapi_issue_events (store_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_spapi_issue_events_recent ON spapi_issue_events (occurred_at DESC);
