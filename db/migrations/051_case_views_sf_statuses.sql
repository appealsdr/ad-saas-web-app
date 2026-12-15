-- 051_case_views_sf_statuses.sql
-- Saved Cases views can also filter on exact Salesforce Case.Status values ("Detailed status"),
-- next to the status groups. Both filters apply together.
--
-- sf_statuses : Salesforce Case.Status values, e.g. {Draft,"Waiting on Amazon"} (empty = any)
--
-- Since this release `statuses` holds open | in_progress | waiting_client | waiting_amazon | closed.
-- Rows saved earlier may still hold the old ids waiting / resolved; the app maps them when it reads a view.
ALTER TABLE case_views
  ADD COLUMN IF NOT EXISTS sf_statuses TEXT[] NOT NULL DEFAULT '{}';
