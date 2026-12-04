-- 049_amazon_monitor.sql (investigation-api)
-- Amazon account monitoring on top of the existing per-store SP-API connection:
--   * connection health for SP-API and SP-API Notifications (SPN), checked daily
--   * SPN notification inbox (idempotent on Amazon's NotificationId)
--   * async report requests + normalized evidence snapshots
--   * detected issues ("findings") — the dedupe ledger between detection and a
--     Salesforce Case, so an hourly scan can never open the same case twice
--   * job lease locks + run history for the scheduled jobs
--
-- Purely additive: no existing table or column is altered, so the reporting
-- views (024) and the admin inventory stay valid. Every feature that writes to
-- these tables is OFF by default (src/lib/server/amazon_monitor/config.ts).
-- Re-runnable like every other migration (IF NOT EXISTS everywhere).

-- ─── 1. Per-store monitoring state (one row per store, created lazily) ──────
CREATE TABLE IF NOT EXISTS store_amazon_health (
  store_id                        UUID PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,

  -- SP-API (LWA authorization + data-plane reachability)
  spapi_health                    TEXT NOT NULL DEFAULT 'unknown'
                                  CHECK (spapi_health IN ('unknown', 'healthy', 'degraded', 'lost', 'not_connected')),
  spapi_checked_at                TIMESTAMPTZ,
  spapi_healthy_at                TIMESTAMPTZ,                 -- last time a check fully passed
  spapi_failure_count             INT NOT NULL DEFAULT 0,      -- consecutive failed checks
  spapi_error_code                TEXT,
  spapi_error                     TEXT,
  spapi_authorization_expires_at  TIMESTAMPTZ,                 -- seller authorization renewal date, when known

  -- SPN (notification subscriptions for this seller)
  spn_health                      TEXT NOT NULL DEFAULT 'unknown'
                                  CHECK (spn_health IN ('unknown', 'disabled', 'active', 'partial', 'missing')),
  spn_checked_at                  TIMESTAMPTZ,
  spn_error                       TEXT,

  -- Latest known account health (from ACCOUNT_STATUS_CHANGED or the performance report)
  account_status                  TEXT CHECK (account_status IN ('NORMAL', 'AT_RISK', 'DEACTIVATED')),
  account_status_at               TIMESTAMPTZ,
  ahr_score                       INT,
  ahr_status                      TEXT,
  performance_at                  TIMESTAMPTZ,

  -- Incremental cursors per data stream, e.g. {"finances_posted_after": "2026-11-19T00:00:00Z"}
  cursors                         JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_scan_at                    TIMESTAMPTZ,

  sfdc_synced_at                  TIMESTAMPTZ,
  sfdc_sync_error                 TEXT,

  created_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_store_amazon_health_updated_at ON store_amazon_health;
CREATE TRIGGER trg_store_amazon_health_updated_at
  BEFORE UPDATE ON store_amazon_health
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ─── 2. Connection state changes (append-only → Salesforce Amazon_Connection_Event__c) ─
CREATE TABLE IF NOT EXISTS spapi_connection_events (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  channel          TEXT NOT NULL CHECK (channel IN ('spapi', 'spn')),
  event            TEXT NOT NULL,          -- connected | lost | degraded | restored | expiring | subscription_missing | subscription_restored
  previous_status  TEXT,
  new_status       TEXT NOT NULL,
  detail           TEXT,                   -- redacted error / reason; never a token
  occurred_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sfdc_record_id   TEXT,
  sfdc_synced_at   TIMESTAMPTZ,
  sfdc_attempts    INT NOT NULL DEFAULT 0,
  sfdc_sync_error  TEXT
);
CREATE INDEX IF NOT EXISTS idx_spapi_conn_events_store ON spapi_connection_events (store_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_spapi_conn_events_unsynced ON spapi_connection_events (occurred_at) WHERE sfdc_synced_at IS NULL;

-- ─── 3. SPN subscriptions per store + notification type ─────────────────────
CREATE TABLE IF NOT EXISTS spapi_subscriptions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  notification_type  TEXT NOT NULL,
  subscription_id    TEXT,
  destination_id     TEXT,
  status             TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'active', 'missing', 'error', 'disabled')),
  last_verified_at   TIMESTAMPTZ,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, notification_type)
);

DROP TRIGGER IF EXISTS trg_spapi_subscriptions_updated_at ON spapi_subscriptions;
CREATE TRIGGER trg_spapi_subscriptions_updated_at
  BEFORE UPDATE ON spapi_subscriptions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ─── 4. SPN inbox — Amazon redelivers, so NotificationId is the idempotency key ─
CREATE TABLE IF NOT EXISTS spapi_notifications (
  notification_id    TEXT PRIMARY KEY,
  notification_type  TEXT NOT NULL,
  seller_id          TEXT,
  store_id           UUID REFERENCES stores(id) ON DELETE SET NULL,
  event_time         TIMESTAMPTZ,
  payload            JSONB NOT NULL,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at       TIMESTAMPTZ,
  attempts           INT NOT NULL DEFAULT 0,
  last_error         TEXT
);
CREATE INDEX IF NOT EXISTS idx_spapi_notifications_pending ON spapi_notifications (received_at) WHERE processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_spapi_notifications_store ON spapi_notifications (store_id, received_at DESC);

-- ─── 5. Async report requests (request in one run, collect in a later one) ──
CREATE TABLE IF NOT EXISTS spapi_report_requests (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  report_type      TEXT NOT NULL,
  marketplace_ids  TEXT[] NOT NULL DEFAULT '{}',
  report_id        TEXT,
  status           TEXT NOT NULL DEFAULT 'requested'
                   CHECK (status IN ('requested', 'done', 'failed', 'cancelled')),
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ,
  error            TEXT
);
CREATE INDEX IF NOT EXISTS idx_spapi_report_requests_store ON spapi_report_requests (store_id, report_type, requested_at DESC);
-- At most one in-flight request per store + report type.
CREATE UNIQUE INDEX IF NOT EXISTS uq_spapi_report_requests_inflight
  ON spapi_report_requests (store_id, report_type) WHERE status = 'requested';

-- ─── 6. Normalized evidence snapshots (pruned after the retention window) ───
CREATE TABLE IF NOT EXISTS spapi_snapshots (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id     UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,          -- performance | listing_issues | participations | finances
  captured_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  data         JSONB NOT NULL,
  source_ref   TEXT                    -- e.g. report id
);
CREATE INDEX IF NOT EXISTS idx_spapi_snapshots_store_kind ON spapi_snapshots (store_id, kind, captured_at DESC);

-- ─── 7. Findings — the case-creation ledger ─────────────────────────────────
-- One ACTIVE finding per (store, issue type, subject). The hourly scan upserts
-- into this table; a Salesforce Case is created at most once per finding (the
-- Case also carries the finding id as an external id, so a crash between the
-- Salesforce write and the local update cannot produce a second case).
CREATE TABLE IF NOT EXISTS spapi_issue_findings (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  issue_type       TEXT NOT NULL,      -- catalog key, e.g. ACCOUNT_AT_RISK (amazon_monitor/catalog.ts)
  subject_key      TEXT NOT NULL,      -- what it is about: marketplace id, SKU, order id, policy category…
  severity         TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  confidence       TEXT NOT NULL CHECK (confidence IN ('high', 'low')),
  status           TEXT NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'review', 'case_created', 'linked_existing', 'suppressed', 'resolved')),
  title            TEXT NOT NULL,
  summary          TEXT,
  evidence         JSONB NOT NULL DEFAULT '{}'::jsonb,
  sources          TEXT[] NOT NULL DEFAULT '{}',
  occurrences      INT NOT NULL DEFAULT 1,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at      TIMESTAMPTZ,
  sfdc_case_id     TEXT,
  case_created_at  TIMESTAMPTZ,
  case_attempts    INT NOT NULL DEFAULT 0,
  last_case_error  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_spapi_findings_active
  ON spapi_issue_findings (store_id, issue_type, subject_key) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS idx_spapi_findings_open ON spapi_issue_findings (first_seen_at) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_spapi_findings_store ON spapi_issue_findings (store_id, last_seen_at DESC);

DROP TRIGGER IF EXISTS trg_spapi_issue_findings_updated_at ON spapi_issue_findings;
CREATE TRIGGER trg_spapi_issue_findings_updated_at
  BEFORE UPDATE ON spapi_issue_findings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ─── 8. Scheduled job bookkeeping ───────────────────────────────────────────
-- Lease lock: App Runner can run several instances, and a scheduler can fire
-- twice; only the holder of an unexpired lease runs a job. A crashed holder's
-- lease simply expires — no manual unlock needed.
CREATE TABLE IF NOT EXISTS job_locks (
  job           TEXT PRIMARY KEY,
  holder        TEXT NOT NULL,
  locked_until  TIMESTAMPTZ NOT NULL,
  acquired_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS job_runs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job          TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
  dry_run      BOOLEAN NOT NULL DEFAULT true,
  cursor_in    TEXT,
  cursor_out   TEXT,
  stats        JSONB NOT NULL DEFAULT '{}'::jsonb,
  error        TEXT,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs (job, started_at DESC);

-- ─── 9. Manual checks from the admin panel, and change history ──────────────
ALTER TABLE job_runs ADD COLUMN IF NOT EXISTS store_id UUID REFERENCES stores(id) ON DELETE CASCADE;
ALTER TABLE job_runs ADD COLUMN IF NOT EXISTS requested_by TEXT;
ALTER TABLE job_runs ADD COLUMN IF NOT EXISTS trace JSONB;
CREATE INDEX IF NOT EXISTS idx_job_runs_store ON job_runs (store_id, started_at DESC) WHERE store_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS spapi_monitor_changes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id     UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  area         TEXT NOT NULL,
  subject      TEXT NOT NULL,
  old_value    TEXT,
  new_value    TEXT,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_spapi_monitor_changes_store ON spapi_monitor_changes (store_id, occurred_at DESC);
