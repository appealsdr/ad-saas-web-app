-- 052_store_merge.sql
-- Admin "Store merge": fold a duplicate store of the SAME account (the SOURCE) into the store that stays (the SURVIVOR).
-- Typical case: the client created a store and granted SP-API access, then staff created a second store under a
-- different name and all the cases ended up there. Everything that hangs off the source store is moved to the
-- survivor, then the source row is deleted. store_merges is the permanent record (no FKs to stores, so it outlives
-- the deleted source): the staff's choices, a secret-free snapshot of the source store, every moved row count and
-- the Salesforce outcome.
CREATE TABLE IF NOT EXISTS store_merges (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  survivor_store_id  UUID NOT NULL,
  source_store_id    UUID NOT NULL,
  source_sfdc_store_id TEXT,
  actor_ref          TEXT NOT NULL,
  reason             TEXT NOT NULL,
  choices            JSONB NOT NULL,   -- what staff selected
  source_snapshot    JSONB NOT NULL,   -- the retired store's row, without tokens
  moved              JSONB NOT NULL,   -- rows moved per table
  sf_result          JSONB,            -- Salesforce re-pointing outcome (null = not attempted)
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_store_merges_account  ON store_merges (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_merges_survivor ON store_merges (survivor_store_id);
CREATE INDEX IF NOT EXISTS idx_store_merges_source   ON store_merges (source_store_id);
