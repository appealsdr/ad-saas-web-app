-- 057: how many Amazon calls the monitor makes, per hour and operation.
--
-- Counted in memory and saved at the end of each run. Used only by the admin
-- monitoring page (usage, error rate, throttling). No seller, store, token or
-- response data is kept here.
CREATE TABLE IF NOT EXISTS spapi_api_usage (
  hour          TIMESTAMPTZ NOT NULL,
  operation     TEXT NOT NULL,
  status_class  TEXT NOT NULL CHECK (status_class IN ('2xx', '4xx', '429', 'auth', '5xx', 'network')),
  calls         INT NOT NULL DEFAULT 0,
  total_ms      BIGINT NOT NULL DEFAULT 0,
  max_ms        INT NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, operation, status_class)
);
CREATE INDEX IF NOT EXISTS idx_spapi_api_usage_hour ON spapi_api_usage (hour DESC);
