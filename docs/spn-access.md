# SPN access (Amazon Service Provider Network)

A store has two independent Amazon grants:

| Grant | How it is set | Local column |
|---|---|---|
| SP-API | OAuth: Amazon returns tokens to the app | `stores.spapi_status` |
| SPN | The client grants access in Seller Central and confirms it on `/stores/<id>/spn` | `stores.spn_access_granted` |

The app cannot verify SPN access with Amazon. The client's confirmation is the record.

"SPN" in `src/lib/server/amazon_monitor/` and `SPN_Status__c` mean **SP-API Notifications**, a different thing.

## Salesforce fields to create on `Store__c`

| Label | API name | Type | Value |
|---|---|---|---|
| SP-API Access Granted | `SP_API_Access_Granted__c` | Checkbox (default off) | SP-API is connected |
| SP-API Connected At | `SP_API_Connected_At__c` | Date/Time | Last successful Amazon consent |
| SPN Access Granted | `SPN_Access_Granted__c` | Checkbox (default off) | Client confirmed SPN access |
| SPN Access Granted At | `SPN_Access_Granted_At__c` | Date/Time | When they confirmed |
| SPN Access Confirmed By | `SPN_Access_Confirmed_By__c` | Email | Who confirmed |

The integration user needs read and edit access to all five. Until a field exists, the write fails, is logged
under `salesforce.store_access`, and nothing else is affected.

The app writes these when a grant changes and when a store is created in or synced to Salesforce. A failed write
is not retried automatically. To repair or backfill (including stores connected before the fields existed), use
**Sync to Salesforce** on the store in the admin console. A grant the app knows nothing about is not written, so
values set by hand in Salesforce are kept.

## Video and link

The video is set in `src/lib/spn-config.ts`:

1. Put the video (`.mp4` or `.webm`) in `static/videos/spn/`. `static/videos/` holds one subfolder per page.
2. Set `videoPath` to `/videos/spn/<file name>`. Empty shows a placeholder.
3. Commit both and deploy.

"Open Amazon Seller Central" goes to the `SPN_SELLER_CENTRAL_URL` app variable (a plain App Runner environment
variable, not a secret). It must start with `https://`; when it is missing or does not, the default
`sellerCentralUrl` in `src/lib/spn-config.ts` is used.

The video is public to anyone who has its link,
and it is stored in git, where GitHub rejects files over 100 MB.

## Deploy

Apply `db/migrations/050_stores_spn_access.sql`: the dashboard, store pages and admin account pages read the new
columns and fail without them. A push to `staging` or `main` deploys automatically and does not run migrations.

Apply it before the push if the database is reachable. Otherwise apply it as soon as the deploy finishes with
`POST /api/admin/apply-migration`, header `x-admin-secret: $ADMIN_OPS_SECRET`, body
`{"file":"050_stores_spn_access.sql"}`.
