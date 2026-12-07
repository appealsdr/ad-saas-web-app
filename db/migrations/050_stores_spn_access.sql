-- 050_stores_spn_access.sql
-- Amazon Service Provider Network (SPN) access, per store. Unlike SP-API there is no OAuth callback or token:
-- the client grants access in Seller Central and then confirms it here.
--
-- spn_access_granted: NULL = never answered, TRUE = client confirmed, FALSE = confirmation withdrawn.
--
-- Not related to store_amazon_health.spn_health, which is about SP-API Notifications.

ALTER TABLE stores
  ADD COLUMN IF NOT EXISTS spn_access_granted    BOOLEAN,
  ADD COLUMN IF NOT EXISTS spn_access_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS spn_access_updated_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- Admin reporting projection (views may only gain columns at the end).
CREATE OR REPLACE VIEW reporting.stores WITH (security_barrier = true) AS
  SELECT id, account_id, created_by, name, marketplaces, seller_id, seller_primary_email,
         store_email, business_name, country, description, sfdc_store_id,
         spapi_status, spapi_access_token_expires_at, spapi_connected_seller_id,
         spapi_connected_at, spapi_last_error, point_of_contact_id,
         active_service_contract_id, created_at, updated_at,
         spn_access_granted, spn_access_updated_at, spn_access_updated_by
  FROM public.stores;
