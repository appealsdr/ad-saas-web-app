# SP-API monitoring: what we track and how

Admin-only observation phase. Everything below is visible in **Admin → Accounts → (account) → SP-API Monitoring**.
Design background is in [spapi-investigation.md](spapi-investigation.md).

## 1. What the customer sees

Nothing. With `SPAPI_MONITOR_CUSTOMER_FACING` unset (the default):

| Could have been visible to a customer | Now |
|---|---|
| Store status flips to "error / reconnect" | never written |
| Salesforce `Store__c` fields and connection events | never written |
| Salesforce Cases and Case comments (shown in the Cases tab) | never created |
| Extra work during the seller's Amazon sign-in | skipped |

This holds even if dry run is turned off. **Run check now** is observe-only whatever the environment says.

## 2. Two ways data is collected

| | Manual check | Scheduled monitoring |
|---|---|---|
| Starts | admin clicks **Run check now** (admin role; viewers can only read) | a scheduler calls `POST /api/jobs/<job>` |
| Needs | migration 049 and the SP-API env vars | also `SPAPI_MONITOR_ENABLED=true`, a `jobs` API key and a scheduler running `scripts/jobs/driver.mjs` |
| Scope | one store | every connected store (or the allowlist) |
| Recorded | each step and each Amazon call, plus all data | all data, plus counters per run |

**For a 2–3 week investigation you need the scheduler.** Without it, history only grows when somebody clicks.

Scheduled jobs: `spapi-connection-check` daily, `spapi-issue-scan` hourly, `spn-drain` every 5 minutes (only useful with notifications on).

## 3. What we read from Amazon

| Data | Amazon source | How often | Fields kept | Amazon role needed |
|---|---|---|---|---|
| Connection health | LWA token refresh, then `getMarketplaceParticipations` | every check | healthy / degraded / lost, error code and message, failures in a row, last healthy time | any approved role |
| Authorization renewal | calculated from the connect date (365 days) | every check | due date; reminder event from 30 days before | none |
| Account Health | report `GET_V2_SELLER_PERFORMANCE_REPORT` | requested at most every 24 h, collected on a later check | per marketplace: account status, health rating and its status, order defect rate (FBA and FBM, with claims, chargebacks, negative feedback), late shipment, cancellation, valid tracking, on-time delivery, policy violation counts per category | Selling Partner Insights |
| Listing problems | `searchListingsItems`, errors only | every scan | SKU, ASIN, product name, issue code and message, enforcement actions | Product Listing |
| Claims and chargebacks | Finances `listFinancialEvents` | every scan, from the first check onward | order id, posted date, amount, currency, marketplace | Finance and Accounting |
| Marketplaces | `getMarketplaceParticipations` | every scan | participating, has suspended listings | any approved role |
| Notifications (optional) | SP-API Notifications through SQS | every 5 min | the whole notification payload; used for account status changes | Selling Partner Insights, Product Listing |

Not collected: buyer names, addresses, emails or messages. No token is shown in the panel or written to the trace.

## 4. How a result is decided

**Connection**

| Amazon's answer | Health |
|---|---|
| success | healthy |
| grant rejected (`invalid_grant`) or HTTP 401 / 403 | lost immediately |
| throttled, Amazon error, network | degraded; lost after 2 failures in a row |
| our app credentials rejected | the check stops; no store is blamed |

**Findings** (possible issues)

| Rule | Raised when |
|---|---|
| Account at risk / deactivated | Amazon reports that status (report or notification), or the health rating is in the at-risk band |
| Order defect rate | above 1% (watch from 0.8%) |
| Late shipment rate (FBM) | above 4% (watch from 3.2%) |
| Cancellation rate (FBM) | above 2.5% (watch from 2%) |
| Valid tracking rate (FBM) | below 95% (watch up to 96%) |
| Policy violations | a category count goes up. The impact tier is **our estimate** from the category and rating drop; Amazon does not give one. Counts present in the first report are marked pre-existing and are review-only |
| Blocked listing | a listing has an enforcement action |
| A-to-z claim, chargeback | a new one is posted |

Each finding is **open** (clear signal; would become a Case once customer-facing) or **review** (for a person to judge). A repeat sighting updates the same finding. A condition Amazon stops reporting becomes **resolved**. Claims and violations are events and do not resolve by themselves.

The full list of 37 case types, with what can and cannot be detected for each, is at the bottom of the admin tab (source: `src/lib/server/amazon_monitor/catalog.ts`).

## 5. Where it is stored

| Table | Holds | Panel section | Kept |
|---|---|---|---|
| `store_amazon_health` | current state per store | Stores, Manual check | current value only |
| `spapi_monitor_changes` | before → after for anything that differs from the previous check | Change history | not pruned |
| `spapi_issue_findings` | possible issues and their evidence | Findings | not pruned |
| `spapi_connection_events` | connected, degraded, lost, restored, expiring | Connection history | not pruned |
| `spapi_snapshots` | the data as read: performance, listing_issues, participations, finances | Account health, Latest saved data | 90 days, latest two of each kind always kept |
| `spapi_report_requests` | report requests and their outcome | Report requests | not pruned |
| `spapi_subscriptions`, `spapi_notifications` | notification setup and messages | Notification sections | notifications 90 days |
| `job_runs` | every run; manual ones with step trace, Amazon calls and who started it | Manual check, history, Scheduled runs | not pruned |

Pruning happens during the scheduled issue scan.

The panel shows the newest entries only (100 findings, 200 changes, 50 connection events, 15 manual runs, 15 scheduled runs, and the latest snapshot of each kind). Older rows stay in the database.

### Focus marketplace and issue history

- `SPAPI_MONITOR_MARKETPLACES` (default `US`) limits what the scan reads and records. Reports, listing scans, participations and findings for other marketplaces are skipped. Widen it by adding codes, for example `US,CA`.
- `spapi_issue_events` (migration 054) keeps every change to an issue, append-only: detected, severity changed, escalated, evidence added, resolved. Each event carries the reason (rule, observed value, threshold) and the source (Amazon source names, the job run). A re-sighting that changed nothing writes no event.

### Extra detail collected for an issue (enrichment)

After the scan records a **blocked listing**, it looks up each affected SKU (up to `SPAPI_MONITOR_ENRICH_MAX_SKUS`, default 10) and keeps the answer with the issue:

| Amazon call | Role | Kept |
|---|---|---|
| `getListingsItem` | Product Listing | status (buyable / discoverable), price, stock by channel, issues with their enforcement actions |
| `getCatalogItem` | Product Listing | brand, title, main image, sales rank |
| `getListingsRestrictions` | Product Listing | whether the seller may list the ASIN, and the approval link when not |

- It runs only when the issue is new, its SKU list changed, or the detail is older than `SPAPI_MONITOR_ENRICH_MAX_AGE_HOURS` (default 24), and stops before the run's time budget ends. Calls are paced by `SPAPI_MONITOR_ENRICH_DELAY_MS` (default 500).
- A 403 (role missing) is recorded as "not available" with the HTTP status, asked once per issue, and never stops the scan. `SPAPI_MONITOR_ENRICH=false` turns it off. The calls are read-only.
- The result is on the issue page ("Collected from Amazon"), in the history (an "Extra detail collected" event with the operations used), in the Case block ("Details collected from Amazon") and as a raw snapshot (`enrichment_listing`).
- **Claims and chargebacks** get the same treatment per order (the newest `SPAPI_MONITOR_ENRICH_MAX_ORDERS`, default 5; orders already looked up are reused; orders on a marketplace outside the focus are skipped):

  | Amazon call | Role | Kept |
  |---|---|---|
  | `listFinancialEventsByOrderId` | Finance and Accounting | sale, refund, claim, chargeback and adjustment amounts with dates, and the net |
  | `getOrder` | Inventory and Order Tracking | status, purchase / ship-by / deliver-by dates, fulfilment channel, items shipped, replacement flag, total |
  | `getOrderItems` | Inventory and Order Tracking | product title, SKU, ASIN, quantity, price |

  No buyer data is read or stored (no name, address, email or phone), and the raw order and item answers are not saved, only the raw money trail. A 403 on one call (for example the Orders role) is recorded once and the rest is still kept. Order calls are paced at twice the delay because Amazon allows fewer of them.
- **Account Health issues** (at risk, deactivated, FBA / FBM suspension) are explained from data the monitor already saved, so they need no extra Amazon call or role: the status changes (from status-change notifications and from differences between saved reports), the rating's movement over the saved reports (up to 45 days), the score by report, and the metrics Amazon currently rates bad (order defect, late shipment, cancellation, tracking, on-time delivery and policy counts, each with its target). It is rebuilt when a new report or status change arrives. A real-time account lookup (`getAccount`) is not used yet.
- The response fields were written from Amazon's documented shapes and are read defensively; confirm them once against a real seller account.

### Monitoring page (admin)

`/admin/spapi-monitoring` (nav: SP-API Monitoring; viewers may read) shows whether the monitor is healthy and what it costs:

- a **needs attention** summary: a job late (no success within three expected intervals: scan hourly, connection check daily, notifications every 15 min), stores that lost their connection, Amazon denying calls (a role is probably missing), Cases closed while the issue is still reported, Case creation failures, notifications waiting over 30 min;
- **Amazon calls**, last 24 hours, per hour and per operation: calls, not-OK share, throttled (429), denied (401/403), average and slowest time. The counts are kept in memory and saved at the end of each run in `spapi_api_usage` (migration `057`, hourly rows, 90 days, no seller or response data);
- what the runs did (stores scanned, extra-detail lookups, Case status reads and updates, failures), the errors logged by the monitor (redacted), stores with a connection problem or no scan for 6 hours, and how issues are being handled (waiting, Cases open/closed, time to a Case, time a Case stays open, Salesforce updates and errors, admin actions).

### Reading the Case back (what technicians did)

For every issue that has a Salesforce Case, the scan reads the Case (read only, one query per 100 Cases, at most every 30 minutes per issue) and keeps its **Status, owner, whether it is closed and when, and when it last changed** on the issue (migration `056`). The issue page and list show them, the overview shows a Cases-by-status table, and a Case **closed while Amazon still reports the issue** is flagged in red and has its own list filter. Changes (status, closed, reopened, owner) are written to the issue's history. The first read is only a baseline, and a Case that cannot be found is recorded once. `SPAPI_MONITOR_SYNC_CASE_STATUS=false` turns it off; `SPAPI_MONITOR_MAX_CASE_STATUS_READS_PER_RUN` (default 100) limits a run. An admin can read one Case immediately with "Read Case status now". Nothing is written to Salesforce.

### Syncing an issue to Salesforce (admin)

Review an issue under **Admin → SP-API Issues**, use **Preview what would be sent**, then **Sync to Salesforce** (platform admin, fresh MFA, audited).

- It creates a Case with `Origin = WebApp-Api-Salesforce` (that picklist value must exist in Salesforce). If an open Case for the same store and issue exists, the issue is linked to it and its description is not touched.
- It is blocked until `SPAPI_MONITOR_ENABLED=true`, `SPAPI_MONITOR_DRY_RUN=false`, `SPAPI_MONITOR_CUSTOMER_FACING=true` and `SPAPI_MONITOR_CREATE_CASES=true`, because customers see Cases. The page says which switch is missing. Preview works at any time.
- After the first sync, each scan keeps the Case current (`SPAPI_MONITOR_SYNC_CASE_UPDATES`, default on; at most `SPAPI_MONITOR_MAX_CASE_UPDATES_PER_RUN`, default 25). Only the block between the "Amazon monitor" marker lines in the Description is rewritten; text people write elsewhere, Priority and Status are never changed. An unchanged issue sends nothing, and a closed Case is left alone. A comment is added when severity, status or the summary changes. When Amazon stops reporting the issue the block says so, and a comment asks a person to verify and close the Case.
- The scan no longer opens Cases by itself. Set `SPAPI_MONITOR_AUTO_CREATE_CASES=true` to bring that back (still needs the four switches above).
- Migration 055 adds `sf_sync_origin`, `sf_synced_by`, `sf_synced_at`, `sf_last_hash`, `sf_last_sent_at` and `sf_update_error` to `spapi_issue_findings`.

## 6. Limits to keep in mind

- The first check requests the Account Health report. A later check, usually minutes later, collects it.
- The first check only starts the claims and chargebacks clock; older ones are not imported. Each later check covers at most 7 days from where the last one stopped.
- Listings: North American marketplaces only, at most 5 pages (100 listings with errors) per check. Beyond that, the change history can show listings coming and going.
- Change history starts at the first check. Nothing earlier can be reconstructed.
- Amazon sends no event when a seller revokes access; we notice at the next check.
- Notifications stay off until the AWS queue is set up (spapi-investigation.md §2.3) and dry run is off, because subscribing is a write to Amazon. It is not visible to the customer.
- Production data depends on Amazon approving the restricted roles, and sellers who connected earlier may need to re-authorize.

## 7. Turning it on for the investigation

1. Apply `db/migrations/049_amazon_monitor.sql`.
2. Deploy, then use **Run check now** on one connected store.
3. For continuous history: set `SPAPI_MONITOR_ENABLED=true` (leave dry run and customer-facing at their defaults), create a key with `node scripts/issue-api-key.mjs "Scheduler - amazon monitor" jobs`, and schedule `scripts/jobs/driver.mjs`.
4. Optionally limit scheduled runs with `SPAPI_MONITOR_STORE_ALLOWLIST`.

## 8. Before showing anything to customers

1. Review the **open** findings that piled up. Once Cases are enabled, the scan will start creating them (capped at 10 per run and 3 per store per day). Mark the unwanted ones `suppressed` first.
2. Calibrate the violation tiers on real accounts.
3. Then set `SPAPI_MONITOR_CUSTOMER_FACING=true` together with `SPAPI_MONITOR_DRY_RUN=false`, and add `SPAPI_MONITOR_SYNC_SALESFORCE` and `SPAPI_MONITOR_CREATE_CASES` one at a time.

Any new customer screens would be separate work; none exist yet.
