-- 047_custom_subscription_requests.sql
-- A client's request for custom subscription pricing. The request itself is a Salesforce Opportunity
-- (negotiated there); this row only remembers which one, so the app can keep the "Custom pricing" form
-- locked while it is open. The form's free text is stored on the Opportunity, not here.
--
-- At most one open row per account (closed_at IS NULL) — it also stops two submits creating two
-- Opportunities. A row without sfdc_opportunity_id is a submit still in progress.

CREATE TABLE IF NOT EXISTS custom_subscription_requests (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  requested_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  store_id             UUID REFERENCES stores(id) ON DELETE SET NULL,
  term_months          INTEGER NOT NULL,
  sfdc_opportunity_id  TEXT,
  requested_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at            TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_subscription_requests_open
  ON custom_subscription_requests (account_id) WHERE closed_at IS NULL;

-- Admin reporting projection.
-- Re-run db/admin/provision_sql_reader.sql so the SQL reader role can read it.
CREATE OR REPLACE VIEW reporting.custom_subscription_requests WITH (security_barrier = true) AS
  SELECT id, account_id, requested_by, store_id, term_months, sfdc_opportunity_id, requested_at, closed_at
  FROM public.custom_subscription_requests;
