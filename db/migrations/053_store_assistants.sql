-- 053_store_assistants.sql
-- Assistants: app users who work only on Cases, plus case-level assignment.
--
--  * users.role gains 'assistant' (read-only store view, full access to the Cases assigned to them).
--  * store_assistants : which assistants are attached to which store (store level).
--  * case_assignments : who a Salesforce Case is assigned to (case level). A case without a row belongs to the
--                       store's point of contact.
--  * message_mentions : contacts tagged (@) in a conversation message, so they can be notified.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users
  ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'admin', 'member', 'assistant'));

CREATE TABLE IF NOT EXISTS store_assistants (
  store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  contact_id  UUID NOT NULL REFERENCES account_contacts(id) ON DELETE CASCADE,
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_store_assistants_contact ON store_assistants (contact_id);

CREATE TABLE IF NOT EXISTS case_assignments (
  sfdc_case_id  TEXT PRIMARY KEY,
  store_id      UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  contact_id    UUID NOT NULL REFERENCES account_contacts(id) ON DELETE CASCADE,
  assigned_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  assigned_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_case_assignments_contact ON case_assignments (contact_id);
CREATE INDEX IF NOT EXISTS idx_case_assignments_store ON case_assignments (store_id);

CREATE TABLE IF NOT EXISTS message_mentions (
  sfdc_message_id  TEXT NOT NULL,
  contact_id       UUID NOT NULL REFERENCES account_contacts(id) ON DELETE CASCADE,
  context_type     TEXT NOT NULL,          -- Case | Store__c | Account
  context_id       TEXT NOT NULL,          -- Salesforce id of the conversation record
  created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (sfdc_message_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_message_mentions_contact ON message_mentions (contact_id, created_at DESC);
