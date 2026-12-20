-- 056: remember what Salesforce says about the Case of an SP-API issue.
--
-- The monitor reads the Case back (read only) so the admin pages show whether
-- a technician has started, replied or closed it, and can flag a Case closed
-- while Amazon still reports the issue. Admin-only monitor data.
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_case_status       TEXT;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_case_closed       BOOLEAN;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_case_closed_at    TIMESTAMPTZ;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_case_owner        TEXT;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_case_modified_at  TIMESTAMPTZ;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_status_checked_at TIMESTAMPTZ;
ALTER TABLE spapi_issue_findings ADD COLUMN IF NOT EXISTS sf_status_error      TEXT;

CREATE INDEX IF NOT EXISTS idx_spapi_findings_case_status_due
  ON spapi_issue_findings (sf_status_checked_at NULLS FIRST) WHERE sfdc_case_id IS NOT NULL;
