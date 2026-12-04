# SP-API investigation: notifications, connection health, account issues → Salesforce Cases

> **Branch:** `investigation-api` (from `staging` @ `b5ebddd`) · **Date:** 2026-11-20
> **Status:** design + working, switched-off implementation. Nothing runs until `SPAPI_MONITOR_ENABLED=true`. Nothing is written to Salesforce until dry run is turned off, and Cases need a third switch on top of that.
> Supersedes the planning notes in [`SPAPI_NOTIFICATIONS_PLAN.md`](../SPAPI_NOTIFICATIONS_PLAN.md) (its open questions are answered in §9).
> **Current phase: admin-only observation.** Nothing customer-visible happens unless `SPAPI_MONITOR_CUSTOMER_FACING=true`; see [spapi-monitoring-tracked-data.md](spapi-monitoring-tracked-data.md). Statements below about writes to Salesforce, store status or the connect hook assume that switch is on.

**Terminology.** "SN / SPN" in the request is read as **SP-API Notifications**: Amazon's Notifications API, which pushes events such as "account at risk" or "listing suppressed" to a queue we own. "SP-API" is the per-store Login-with-Amazon connection the app already has (`/auth/spapi/*`, `src/lib/server/spapi.ts`).

---

## 0. Summary

| Ask | Answer in this branch |
|---|---|
| Configuration for SPN and SP-API | `src/lib/server/amazon_monitor/config.ts` covers env vars, safe defaults and validation. AWS + Amazon setup is in §2. One-time destination script: `scripts/spn-setup.mjs`. |
| How the flow works | §3: on connect, a 5-minute notification drain, an hourly scan and a daily connection check. |
| Send connection info to Salesforce | Current state goes in fields on `Store__c`. History goes in a new child object `Amazon_Connection_Event__c`. A Flow alerts the team on **Lost**. See §4. |
| Daily check + "know when we lose it" | `spapi-connection-check` job (§3.4). Amazon sends **no** event when a seller revokes access. We detect it daily (`invalid_grant` / HTTP 403) and record a **Lost** event. |
| What the API gives for health, violations, listing issues and a 360° view | §5. Per case type for all 37 types: 13 auto-detectable, 14 indirect signal, 6 context-only, 4 not covered. |
| Issue → Case, hourly, all info collected, safe | `spapi-issue-scan` job (§6) with the safety measures in §7. |

---

## 1. What exists today (unchanged)

- **Connection:** the seller clicks *Connect via SP-API*, approves in Seller Central, and `/auth/spapi/callback` stores the refresh and access tokens on `stores`. The callback also records `spapi_connected_seller_id` and the marketplaces, then pushes Seller ID and marketplaces to `Store__c`.
- **Data already used:** `getMarketplaceParticipations` (Sellers API) and `GET_SALES_AND_TRAFFIC_REPORT` (revenue-at-risk on a case).
- **Salesforce:** JWT bearer client (`src/lib/server/salesforce/*`), Postgres first, then a best-effort sync.
- **Hosting:** AWS App Runner. There is no cron, a request is capped at 120 s, and an instance cannot receive pushes. This shapes the design in §3.

---

## 2. Configuration

### 2.1 Environment variables

All are optional. **Defaults are safe:** with no variables set, nothing runs.

| Variable | Default | Meaning |
|---|---|---|
| `SPAPI_MONITOR_ENABLED` | `false` | Master switch. When off, every job returns `skipped`. |
| `SPAPI_MONITOR_DRY_RUN` | `true` | Detect and record locally. **Write nothing to Salesforce** and don't create SPN subscriptions. |
| `SPAPI_MONITOR_CUSTOMER_FACING` | `false` | Required for anything a customer can see: Salesforce records and Cases, store status writes, work during sign-in. |
| `SPAPI_MONITOR_SYNC_SALESFORCE` | `false` | Push connection status and events to Salesforce. Needs dry run off. |
| `SPAPI_MONITOR_CREATE_CASES` | `false` | Open Salesforce Cases. Needs the master switch on **and** dry run off. |
| `SPAPI_MONITOR_STORE_ALLOWLIST` | (all) | Comma-separated store ids. When set, only these stores are touched (pilot). |
| `SPAPI_MONITOR_MAX_CASES_PER_RUN` | `10` | Cap on new cases per job call. |
| `SPAPI_MONITOR_MAX_CASES_PER_STORE_PER_DAY` | `3` | Cap per store over a rolling 24 h. |
| `SPAPI_MONITOR_MAX_STORES_PER_RUN` | `25` | Stores per job call. The driver keeps calling with a cursor. |
| `SPAPI_MONITOR_RUN_BUDGET_MS` | `45000` | A call stops starting new stores after this long. |
| `SPAPI_MONITOR_AUTO_CASE_TYPES` | catalog default | Comma list of case-type keys allowed to open Cases, or `none`. |
| `SPAPI_MONITOR_CASE_ORIGIN` | (unset) | `Case.Origin` value. Left unset because restricted picklists reject unknown values. |
| `SPAPI_MONITOR_LOST_AFTER_FAILURES` | `2` | Consecutive *transient* failures before a connection counts as Lost. |
| `SPAPI_AUTHORIZATION_TTL_DAYS` / `_WARN_DAYS` | `365` / `30` | Renewal reminder. `0` disables it (see §9, item 12). |
| `SPAPI_MONITOR_PERFORMANCE_REPORT_MAX_AGE_HOURS` | `24` | How often the Account Health report is re-requested. |
| `SPAPI_MONITOR_LISTING_PAGES` | `5` | Pages of `searchListingsItems` per store per hour (20 listings per page). |
| `SPAPI_MONITOR_REPEAT_WINDOW_DAYS` | `180` | A second violation in the same category inside this window counts as a *repeat*. |
| `SPAPI_MONITOR_SNAPSHOT_RETENTION_DAYS` | `90` | Evidence snapshots and processed notifications are pruned after this. |
| `SPN_ENABLED` | `false` | Poll the queue and manage subscriptions. |
| `SPN_AWS_REGION` | `AWS_REGION` | Region of the queue and event bus. |
| `SPN_SQS_QUEUE_URL` | — | The **one** queue the app polls. |
| `SPN_SQS_QUEUE_ARN` / `SPN_AWS_ACCOUNT_ID` | — | Only for the one-time destination setup. |
| `SPN_SQS_DESTINATION_ID` | — | Amazon destination for SQS-delivered types (`ACCOUNT_STATUS_CHANGED`). |
| `SPN_EVENTBRIDGE_DESTINATION_ID` | — | Amazon destination for EventBridge-only types (`LISTINGS_ITEM_*`). |
| `SPN_NOTIFICATION_TYPES` | `ACCOUNT_STATUS_CHANGED, LISTINGS_ITEM_ISSUES_CHANGE, LISTINGS_ITEM_STATUS_CHANGE` | Types each seller is subscribed to (registry in `spn-types.ts`). |
| `SPN_SELF_HEAL` | `true` | The daily check re-creates a missing subscription (not in dry run). |

Existing `SPAPI_APP_ID / SPAPI_LWA_CLIENT_ID / SPAPI_LWA_CLIENT_SECRET / SPAPI_REDIRECT_URI` are reused.

### 2.2 Amazon app roles (Developer Central → app → edit roles)

Each data source degrades on its own. A missing role shows up as HTTP 403 in that source's job stats; it never breaks the run or flips the connection to Lost.

| Role | Unlocks | Phase |
|---|---|---|
| **Selling Partner Insights** | `ACCOUNT_STATUS_CHANGED`, Account Health report, feedback report | 1 |
| **Product Listing** | `LISTINGS_ITEM_*` notifications, Listings Items, Listings Restrictions, Catalog, A+ | 1 |
| **Finance and Accounting** | Finances (A-to-z claims, chargebacks), `getAccount` | 1 |
| Amazon Fulfillment | FBA inventory, storage limit/usage reports | 2 |
| Inventory and Order Tracking | Orders (no PII) for late-shipment, cancellation and feedback root cause | 2 |
| Pricing | `PRICING_HEALTH`, `ANY_OFFER_CHANGED` (brand protection) | 3 |

These are restricted roles. The app is in draft/beta, so **production access needs Amazon's approval. That approval is the gating item.** Sellers who connected before a role was added must **re-authorize** before the new role applies to them.

### 2.3 AWS setup (one time)

1. **SQS queue** `spapi-notifications` (standard) with a **dead-letter queue** (`maxReceiveCount=5`) and a CloudWatch alarm on DLQ depth > 0.
2. **Queue policy:** allow Amazon's SP-API notification principal to `sqs:SendMessage`. Amazon publishes the principal ARN in "Set up notifications with Amazon SQS".
3. `node scripts/spn-setup.mjs --create-sqs`, then copy the printed id into `SPN_SQS_DESTINATION_ID`.
4. `node scripts/spn-setup.mjs --create-eventbridge`. Amazon creates a **partner event source** in our account. Associate it with an event bus and add a rule `{"source":[{"prefix":"aws.partner/sellingpartnerapi.amazon.com"}]}` that targets **the same SQS queue**. Copy the id into `SPN_EVENTBRIDGE_DESTINATION_ID`.
5. **App Runner instance role:** add `sqs:ReceiveMessage`, `sqs:DeleteMessage` and `sqs:GetQueueAttributes` on the queue.
6. **Scheduler** (§3.5): an EventBridge Scheduler and a small Lambda running `scripts/jobs/driver.mjs`. Store the jobs API key in Secrets Manager.
7. **Jobs API key:** `node scripts/issue-api-key.mjs "Scheduler - amazon monitor" jobs`. The `jobs` scope is for the scheduler only; never give it to Salesforce.

---

## 3. How the flow works

```mermaid
flowchart LR
  subgraph Amazon
    LWA[LWA token endpoint]
    SPAPI[SP-API: Reports, Listings, Finances, Sellers, Notifications]
    SPN[Notifications]
  end
  subgraph AWS
    EB[EventBridge partner bus] -->|rule| Q[(SQS spapi-notifications)]
    Q -.-> DLQ[(DLQ + alarm)]
    SCHED[EventBridge Scheduler] --> DRV[Lambda driver.mjs]
  end
  SPN -->|ACCOUNT_STATUS_CHANGED| Q
  SPN -->|LISTINGS_ITEM_*| EB
  DRV -->|POST /api/jobs/* + Bearer jobs key| APP[App Runner: SvelteKit]
  APP -->|poll| Q
  APP <--> SPAPI
  APP <--> LWA
  APP --> PG[(Postgres: health, inbox, snapshots, findings)]
  APP -->|Store__c, Amazon_Connection_Event__c, Case| SF[Salesforce]
  SF -->|Flow: Lost / Expiring / new Case| TEAM[Account team]
```

### 3.1 On connect (existing callback, plus one best-effort call)
After the tokens are saved, `/auth/spapi/callback` calls `onStoreConnected(storeId)`. It never throws and gives up after 8 s. It:
1. marks the connection **healthy** and records a `connected` event (or `restored` after a loss);
2. subscribes the seller to every configured SPN type (not in dry run) and stores each **subscription id**. We need those ids because `ACCOUNT_STATUS_CHANGED` carries no seller id, only the subscription id;
3. pushes status and the event to Salesforce (when sync is on).

### 3.2 Near real time: `spn-drain` (every 5 min)
1. Long-polls SQS in batches of 10. Each message is either a direct SQS delivery or an EventBridge event forwarded by the rule; both are parsed, case-insensitively.
2. Resolves the store from the subscription id (or the seller id) and inserts into `spapi_notifications` with `ON CONFLICT (notification_id) DO NOTHING`. Amazon redelivers messages, and this is the dedupe.
3. **Deletes the SQS message only after the row is committed.** Messages that can't be parsed are left alone, so they land in the DLQ for a person to look at.
4. `ACCOUNT_STATUS_CHANGED` → `AT_RISK` or `DEACTIVATED` triggers an **immediate scan of that store**, so the case opens within minutes, not at the next hour.

### 3.3 Hourly: `spapi-issue-scan`
For each connected store, skipping stores whose connection is **Lost**:
1. **Collect.** Each source can fail on its own:
   - **Account Health report** (`GET_V2_SELLER_PERFORMANCE_REPORT`): requested once the latest snapshot is older than 24 h, then collected on a later run. Report creation is asynchronous and we never poll inside a request.
   - **Listings with ERROR issues** (`searchListingsItems?withIssueSeverity=ERROR&includedData=issues,summaries`).
   - **Finances:** new A-to-z guarantee claims and chargebacks since the stored cursor.
   - **Marketplace participations** (`hasSuspendedListings`).
   - The latest **SPN account status**.
2. **Detect** (`detectors.ts`, pure functions): turns the data into findings. Each finding has a type, subject, severity, confidence, items and evidence.
3. **Record** (`spapi_issue_findings`): one active finding per (store, type, subject). A repeat detection updates it and appends new items. A *condition* Amazon stops reporting is **resolved**. Only types that were actually evaluated in that run can resolve.
4. **Cases** (§6). Only in live mode, and only within the caps.

### 3.4 Daily: `spapi-connection-check`
1. **Forces an LWA refresh.** A cached access token could hide a revocation for up to an hour.
2. Calls `getMarketplaceParticipations` to prove data-plane access.
3. Checks every SPN subscription with `getSubscription` and re-creates missing ones (self-heal, not in dry run).
4. Classifies the result:

   | Result | Meaning | Health |
   |---|---|---|
   | OK | grant valid | **healthy** (event `connected` / `restored`) |
   | LWA `invalid_grant` / HTTP 401–403 | seller revoked or the authorization lapsed | **lost** at once (event `lost`) |
   | 429 / 5xx / network | Amazon or network trouble | **degraded**; **lost** after `LOST_AFTER_FAILURES` days in a row |
   | LWA `invalid_client` | **our** credentials are wrong | **run aborts**; no store is flagged, so there's no mass false alarm |

5. Records health on `store_amazon_health` and appends to `spapi_connection_events` on every change. Outside dry run, a Lost store also gets `stores.spapi_status='error'`, which shows the customer the existing "reconnect" UI.
6. Syncs to Salesforce (§4).
7. Renewal reminder: an `expiring` event 30 days before the 365-day mark, repeated at most once a week.

### 3.5 Scheduling on App Runner
App Runner has no cron and gives no CPU between requests. So **each job call does one bounded batch** (≤ 45 s, ≤ 25 stores) and returns `{ done, nextCursor }`. `scripts/jobs/driver.mjs` loops until `done`. It works as a Lambda handler (EventBridge Scheduler target) and as a CLI for manual runs or GitHub Actions.

| Schedule (EventBridge Scheduler) | Job |
|---|---|
| `rate(5 minutes)` | `spn-drain` |
| `cron(5 * * * ? *)` (hourly) | `spapi-issue-scan` |
| `cron(0 9 * * ? *)` (daily, 09:00 UTC) | `spapi-connection-check` |

Every call takes a **lease lock** on the job name in Postgres. A double fire or a second instance gets `skipped`, never a parallel run, and a crashed holder's lease simply expires. Every call also writes a `job_runs` row with its stats and the dry-run flag.

---

## 4. Salesforce: storing connection info and alerts

**Recommendation:** current state lives as **fields on `Store__c`** (for list views, reports and the store page). History lives as a **child object** (for the audit trail and Flow triggers). Each new event is a new record, so a Flow can alert on it; overwriting a field can't do that reliably.

### 4.1 `Store__c`: new fields (`sf-schema.ts → SF_STORE_FIELDS`)

| Field | Type | Value |
|---|---|---|
| `SP_API_Status__c` | Picklist | Connected · Degraded · Lost · Not Connected · Unknown |
| `SP_API_Connected_At__c` | DateTime | last successful consent |
| `SP_API_Last_Check__c` / `SP_API_Last_Healthy__c` | DateTime | daily check |
| `SP_API_Last_Error__c` | Text(255) | redacted, never a token |
| `SP_API_Authorization_Renewal__c` | Date | consent + 365 d |
| `SPN_Status__c` | Picklist | Active · Partial · Missing · Disabled · Unknown |
| `SPN_Subscriptions__c` | Long text | `ACCOUNT_STATUS_CHANGED: active; LISTINGS_ITEM_ISSUES_CHANGE: missing` |
| `SPN_Last_Notification__c` | DateTime | last notification received for this seller |
| `Amazon_Account_Status__c` | Picklist | Normal · At Risk · Deactivated |
| `Amazon_AHR__c` | Number | Account Health Rating (lowest marketplace) |
| `Amazon_Monitor_Last_Scan__c` | DateTime | last hourly scan |

(`Seller_ID__c` and `Marketplaces__c` already exist and the callback already fills them.)

### 4.2 New object `Amazon_Connection_Event__c` (`SF_CONNECTION_EVENT`)

| Field | Type |
|---|---|
| `External_Id__c` | Text(36), **External ID, Unique**: our event id, so retries upsert instead of duplicating |
| `Store__c` / `Account__c` | Lookups |
| `Channel__c` | Picklist: SP-API · SPN |
| `Event__c` | Picklist: Connected · Lost · Degraded · Restored · Expiring · Subscription Missing · Subscription Restored |
| `Previous_Status__c` / `New_Status__c` | Text |
| `Detail__c` | Long text (redacted error / reason) |
| `Occurred_At__c` | DateTime |

### 4.3 Flows to build in Salesforce

| Trigger | Action |
|---|---|
| Event = **Lost** | Task for the store's account manager ("Seller must reconnect Amazon"), email alert, and optionally an internal Case "SP-API connection lost" so it is tracked to closure |
| Event = **Expiring** | Task: ask the seller to re-authorize before the renewal date |
| Event = **Subscription Missing** (after self-heal failed) | Task for ops: check app roles or re-authorization |
| Event = **Restored** | Close the open "connection lost" Task or Case |
| `Store__c.SP_API_Status__c` = Lost for more than 3 days | Escalation |

### 4.4 Case: new fields (`SF_CASE_FIELDS`)

| Field | Type | Purpose |
|---|---|---|
| `Amazon_Finding_Id__c` | Text(36), **External ID, Unique** | idempotency key, so a case can never be created twice for one finding |
| `Amazon_Issue_Type__c` | Text / Picklist | the case-type label from §5.5 |
| `Amazon_Evidence__c` | Long text (131072) | full structured evidence (JSON) |
| `Amazon_Detected_At__c` | DateTime | first detection |
| `Amazon_Expedite_By__c` | DateTime | 48 h appeal deadline (deactivation / at risk) |

**Until these fields exist, every write fails closed:** it is logged, retried on the next run, and blocks nothing.

---

## 5. What we can get from the API

All facts were checked against Amazon's current docs on 2026-11-20 (§9).

### 5.1 Account health check: `GET_V2_SELLER_PERFORMANCE_REPORT` (+ `ACCOUNT_STATUS_CHANGED`)
This is the Seller Central *Account Health* page as JSON, requested per store (request-only, no schedule):
- **Account status per marketplace:** `NORMAL | AT_RISK | DEACTIVATED`. The `ACCOUNT_STATUS_CHANGED` notification pushes the same status **account-wide** (no marketplace) as `previous → current`.
- **Account Health Rating:** `ahrStatus` and `ahrScore`. Amazon documents no type or range for the score, so we treat a missing score as unknown.
- **Customer service performance:** **Order Defect Rate** split AFN/MFN, with order count and its parts: negative feedback, **A-to-z claims** and **chargebacks** (each with a count and a status).
- **Shipping performance:** **Late Shipment Rate**, **Pre-fulfillment Cancel Rate**, **Valid Tracking Rate**, On-Time Delivery Rate, unit on-time delivery, and the invoice defect rate (US Business).
- Every metric carries the rate, Amazon's own `status` (GOOD | BAD | NONE), the target value and condition, and the reporting window.

### 5.2 Violations
The same report has **per-category defect counts** with a GOOD/BAD/NONE status:
listing policy · product authenticity complaints · product condition complaints · product safety complaints · received IP complaints · suspected IP violations · restricted product policy · food & product safety · customer product reviews policy · other policy violations · document requests, plus a policy-violation warnings count.

**Not exposed:** per-violation detail (ASIN, date, Amazon's *impact level*). So the requested tiers (High critical / High / Medium / Low / No impact, and repeat) are **derived**:

| Derived tier | Rule (`detectors.ts → violationTier`) |
|---|---|
| **High critical** | new violation while the account is AT_RISK/DEACTIVATED, or AHR < 100, or AHR drops ≥ 100 |
| **High impact** | AHR drop ≥ 50, or (no AHR data) a high-impact category: IP, authenticity, safety, restricted products, reviews |
| **Medium impact** | AHR drop ≥ 20, or listing policy / product condition |
| **Low impact** | small AHR drop, or other categories |
| **No impact** | count went up, AHR unchanged |
| **…repeat** | same marketplace + category already had a violation inside 180 days (our own history) |

The drop thresholds are a starting point. **Calibrate them on real accounts before medium/low tiers open cases**; by default only High critical, High impact and High repeat do. The first report for a store is a **baseline**: violations that already exist are recorded as *review*, never auto-cased.

### 5.3 Listing issues
- **`searchListingsItems`** (pull): every SKU with `ERROR` issues. Each issue gives `code`, `message`, `severity`, `categories` (missing/invalid attribute, image, price, qualification required…), `attributeNames`, and **enforcement actions** (`LISTING_SUPPRESSED`, `CATALOG_ITEM_REMOVED`, `SEARCH_SUPPRESSED`, `ATTRIBUTE_SUPPRESSED`) with an exemption status. Filters: `withIssueSeverity`, `withStatus` / `withoutStatus` (BUYABLE / DISCOVERABLE).
- **`LISTINGS_ITEM_ISSUES_CHANGE`** / **`LISTINGS_ITEM_STATUS_CHANGE`** (push, **EventBridge only**): an issue was created or fixed; a listing became buyable or not, or was deleted.
- **`getMarketplaceParticipations`**: a `hasSuspendedListings` flag per marketplace (used as a fallback).
- **`getListingsRestrictions`**: per ASIN, `APPROVAL_REQUIRED | ASIN_NOT_FOUND | NOT_ELIGIBLE` plus the approval link (for brand gating and ungating).
- Phase 2: suppressed-listings report `GET_MERCHANTS_LISTINGS_FYP_REPORT`.

### 5.4 The 360° view of an account
Each case carries this picture (built in `case-builder.ts`):

| Area | Source |
|---|---|
| Identity | store name, Seller ID, marketplaces; phase 2 `getAccount`: legal entity, business type, selling plan, primary contact |
| Connection | SP-API health, last check, SPN subscription status |
| Account health | status per marketplace, AHR, ODR/LSR/PFCR/VTR with trend against the previous report |
| Violations | category counts, before → after, repeat history |
| Listings | suppressed / removed SKUs with codes and enforcement actions |
| Money | A-to-z claims and chargebacks charged (order, amount, date); revenue at risk per ASIN (existing Sales & Traffic) |
| Our relationship | open findings and their cases, Salesforce Account, store point of contact |
| Phase 2 | FBA inventory and storage (limit vs usage), negative feedback (1–2★), A+ content status, orders without PII |

### 5.5 Per case type

**Legend:** 🟢 **auto**: a specific Amazon signal exists, so the scan can open a Case. 🟡 **signal**: indirect; recorded for review, auto-cased only if allowed. 🔵 **context**: not detectable, but API data pre-fills a case a person opens. ⚪ **none**: no Amazon API data.
**Totals:** 13 auto · 14 signal · 6 context · 4 none. Source of truth: `src/lib/server/amazon_monitor/catalog.ts`. This table is generated from it.

| # | Case type | Coverage | Auto-case | How we detect it | What we get onto the case | Amazon sources |
|---|---|---|---|---|---|---|
| 1 | **A-Z Claims** | 🟢 auto | yes | New GuaranteeClaimEventList entries in Finances (claim charged to the seller), plus the A-to-z claims count inside ODR from the Account Health report.<br>_Limit: Claims appear in Finances when they are charged, not when the buyer files them; open (undecided) claims are only visible as a count in the report._ | Amazon order id, claim amount + currency, posted date per claim; A-to-z claims in the current ODR window; Order fulfillment channel and dates (Orders API, no buyer PII) | Finances API, Account Health report, Orders API (no PII) |
| 2 | **Account at Risk of Deactivation** | 🟢 auto | yes | ACCOUNT_STATUS_CHANGED → AT_RISK (near real time; whole account), or accountStatuses AT_RISK for a marketplace / AHR in the at-risk band in the daily Account Health report. | Status per marketplace and when it changed; AHR score + status; All performance metrics and policy violation counts; Open listing issues with enforcement actions; Recent findings for the store | SPN · Account status changed, Account Health report |
| 3 | **Account Ownership Transfer** | 🔵 context | no | Not detectable — a business request.<br>_Limit: Transfers are handled by Seller Support; no API._ | Current legal entity, business type, selling plan, primary contact (getAccount); Marketplaces the account sells in; Account health at time of request | Sellers · account, Sellers · marketplace participations |
| 4 | **Ad Suspension** | 🟡 signal | no | Only through the Amazon Ads API (separate seller consent): servingStatus ADVERTISER_POLICING_SUSPENDED / AD_POLICING_SUSPENDED / ADVERTISER_PAYMENT_FAILURE on campaigns and ads.<br>_Limit: SP-API has no advertising data. Requires a second connection (Ads API LWA consent) per seller._ | Ads profile, suspended campaigns/ads and serving status; Ad spend trend before suspension | Amazon Ads API (separate connection) |
| 5 | **Arbitration** | 🔵 context | no | Not detectable — legal process.<br>_Limit: No API for arbitration filings or reserve decisions._ | Withheld funds / debt recovery / reserve events from Finances; Account status history and prior cases | Finances API, Account Health report |
| 6 | **Blocked Listing - Reinstate Product Listing** | 🟢 auto | yes | Listing issues with an enforcement action (listing suppressed / catalog item removed / search suppressed) from searchListingsItems or LISTINGS_ITEM_ISSUES_CHANGE; hasSuspendedListings=true from participations as a fallback signal. | Per SKU: ASIN, issue code, message, severity, enforcement actions, attribute names; Listing status (buyable / discoverable); Revenue at risk per ASIN (Sales & Traffic report) | SPN · Listing issues changed, SPN · Listing status changed, Listings Items API, Sellers · marketplace participations, Suppressed listings report |
| 7 | **Brand Approval (For a Brand)** | 🔵 context | no | On demand: getListingsRestrictions for the brand's ASINs returns APPROVAL_REQUIRED with the approval link.<br>_Limit: Only answers "may this seller list this ASIN"; Amazon does not push gating changes._ | Restriction reason + approval link per ASIN/condition; Brand and category of the ASINs | Listings Restrictions API, Catalog Items API |
| 8 | **Brand Reinstatement / Ungating** | 🟡 signal | no | Listing issues on existing SKUs that mention brand/approval restrictions, confirmed with getListingsRestrictions (APPROVAL_REQUIRED / NOT_ELIGIBLE).<br>_Limit: No dedicated "brand gated" flag; inferred from issue text + restrictions, so it is review-only by default._ | Affected SKUs/ASINs and brand; Restriction reasons and approval links; Issue codes/messages | Listings Items API, Listings Restrictions API, SPN · Listing issues changed |
| 9 | **Chargeback** | 🟢 auto | yes | New ChargebackEventList entries in Finances; chargeback count inside ODR from the Account Health report. | Order id, amount, posted date per chargeback; Chargebacks in the current ODR window | Finances API, Account Health report |
| 10 | **Expedited appeal within 48 hours** | 🔵 context | no | Not a separate signal — every deactivation / at-risk case is flagged "expedite eligible" with the time Amazon reported the change, so the 48h clock is visible on the case. | Exact time of the status change (notification EventTime); Deadline = change + 48h | SPN · Account status changed, Account Health report |
| 11 | **FBA Account Suspension** | 🟢 auto | yes | Account status DEACTIVATED and the seller fulfils through FBA (AFN orders in the ODR window; FBA inventory as a phase-2 check). | Status change time + marketplace; Full Account Health snapshot; FBA inventory at risk (units, value) — phase 2; Open violations and listing issues | SPN · Account status changed, Account Health report, FBA Inventory API |
| 12 | **FBA Feedback Removal** | 🟢 auto | no | New 1–2★ feedback in GET_SELLER_FEEDBACK_DATA (the report only carries 1–3★) on orders fulfilled by Amazon (AFN, from Orders API).<br>_Limit: Phase 2 (report + Orders API). Whether Amazon will strike the feedback is a human judgement, so it is review-only by default._ | Feedback date, rating, comment, order id; Fulfillment channel; Negative feedback count inside ODR | Seller feedback report, Orders API (no PII), Account Health report |
| 13 | **FBM Account Suspension** | 🟢 auto | yes | Account status DEACTIVATED and the seller fulfils itself (only MFN orders in the ODR window). | Status change time + marketplace; LSR / PFCR / VTR / ODR — usual FBM suspension drivers; Open violations and listing issues | SPN · Account status changed, Account Health report |
| 14 | **FBM Feedback Removal** | 🟢 auto | no | New 1–2★ feedback in GET_SELLER_FEEDBACK_DATA on merchant-fulfilled (MFN) orders.<br>_Limit: Phase 2. Review-only by default (removal eligibility is a judgement call)._ | Feedback date, rating, comment, order id; Fulfillment channel; Negative feedback count inside ODR | Seller feedback report, Orders API (no PII), Account Health report |
| 15 | **High critical violation** | 🟡 signal | yes | New violation (category count up) while the account is AT_RISK/DEACTIVATED or the AHR falls into the critical band / drops by the critical threshold.<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report, SPN · Account status changed |
| 16 | **High impact violation** | 🟡 signal | yes | New violation with an AHR drop ≥ the high threshold, or in a high-impact category (IP, authenticity, safety, restricted products, review manipulation).<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 17 | **High repeat violation** | 🟡 signal | yes | High-impact violation in a category that already had one inside the repeat window (our finding history).<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 18 | **Medium repeat violation** | 🟡 signal | no | Medium-impact violation in a category that already had one inside the repeat window.<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 19 | **Medium impact violation** | 🟡 signal | no | New violation with an AHR drop ≥ the medium threshold, or in a medium-impact category (listing policy, product condition).<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 20 | **Low repeat violation** | 🟡 signal | no | Low-impact violation in a category that already had one inside the repeat window.<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 21 | **Low impact violation** | 🟡 signal | no | New violation with a small AHR drop, or in a low-impact category.<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 22 | **No Impact Violation** | 🟡 signal | no | New violation (category count up) with no AHR change.<br>_Limit: Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers._ | Policy category, marketplace, defect count before → after; Account Health Rating before → after and its status; Account status per marketplace; Prior violations in the same category (repeat history); Listing issues / enforcement actions on affected SKUs | Account Health report |
| 23 | **ODR (Order Defect Rate)** | 🟢 auto | yes | Order Defect Rate above Amazon's 1% target (AFN or MFN) in the Account Health report; "approaching" (≥ 0.8%) is recorded for review. | ODR per channel with order count and defect breakdown (negative feedback, A-to-z claims, chargebacks); Underlying claims/chargebacks from Finances; Trend vs previous report | Account Health report, Finances API, Seller feedback report |
| 24 | **LSR (Late Shipment Rate)** | 🟢 auto | yes | Late Shipment Rate above the 4% target (MFN only); "approaching" (≥ 3.2%) for review. | LSR with late/total shipments; Late orders (ship-by vs shipped date, Orders API phase 2); Trend vs previous report | Account Health report, Orders API (no PII) |
| 25 | **PFCR (Pre-fulfilment Cancel Rate)** | 🟢 auto | yes | Pre-fulfillment Cancel Rate above the 2.5% target (MFN only); "approaching" (≥ 2%) for review. | PFCR with cancelled/total orders; Seller-cancelled orders (Orders API phase 2); Trend vs previous report | Account Health report, Orders API (no PII) |
| 26 | **VTR (Valid Tracking Rate)** | 🟢 auto | yes | Valid Tracking Rate below the 95% target (MFN only); "approaching" (≤ 96%) for review.<br>_Limit: Per-shipment carrier/tracking detail is not in the report._ | VTR with valid/total shipments; Trend vs previous report | Account Health report |
| 27 | **Seller Account Creation** | ⚪ none | no | Not applicable — there is no Amazon account to connect to yet.<br>_Limit: SP-API needs an existing seller account; verification/registration is outside any API._ | — | — |
| 28 | **Storage Increase for FBA** | 🟡 signal | no | storage_usage_volume close to storage_limit_volume in GET_FBA_OVERAGE_FEE_CHARGES_DATA (or overage fees charged); aged/excess units from the inventory planning report.<br>_Limit: Capacity-increase requests themselves have no API — the case is still filed by hand in Seller Central._ | Storage limit vs usage by storage type; Overage fees; Aged / excess units, sell-through; Inbound vs fulfillable units | FBA inventory planning report, FBA Inventory API |
| 29 | **Suspended Account** | 🟢 auto | yes | Account status DEACTIVATED when the fulfilment model is mixed or unknown (otherwise it is filed as FBA/FBM suspension). | Status change time + marketplace; Full Account Health snapshot; Marketplace participation flags; Open violations and listing issues | SPN · Account status changed, Account Health report, Sellers · marketplace participations |
| 30 | **Trademark Application** | ⚪ none | no | Not in SP-API. Trademark status can come from the trademark office (e.g. USPTO) APIs.<br>_Limit: No Amazon API for trademarks or Brand Registry enrollment._ | Brand names on the seller's catalog (Catalog Items) to pre-fill the application | External (non-Amazon) |
| 31 | **Vendor central account review** | ⚪ none | no | Out of scope for a seller connection — Vendor Central accounts authorize separately with vendor roles.<br>_Limit: Would need a separate vendor authorization; vendor APIs have no account-health equivalent._ | — | — |
| 32 | **Brand Protection** | 🟡 signal | no | IP complaint counts in the Account Health report; content changes on brand-owned ASINs (BRANDED_ITEM_CONTENT_CHANGE); new sellers on brand ASINs (ANY_OFFER_CHANGED, phase 3).<br>_Limit: No API for Brand Registry, Project Zero or Transparency._ | IP complaints received / suspected IP violations; Changed attributes on brand ASINs; New offers on brand ASINs | Account Health report, SPN · Branded item content changed, SPN · Offers changed, Catalog Items API |
| 33 | **Listing Creation** | 🔵 context | no | A sales request, not an issue. | Current catalog size and product types; Required attributes for the product type (Product Type Definitions API) | Listings Items API, Catalog Items API |
| 34 | **Listing Optimization** | 🟡 signal | no | Opportunity, not an issue: WARNING-level listing issues (missing/invalid attributes), weak conversion in Sales & Traffic.<br>_Limit: A lead for sales, not a case — never auto-cased._ | SKUs with warnings and missing attributes; Sessions / conversion per ASIN | Listings Items API, Catalog Items API, Sales & Traffic report |
| 35 | **Private Label Launch** | 🔵 context | no | A sales request, not an issue. | Category restrictions for the planned product; Comparable catalog items | Catalog Items API, Listings Restrictions API |
| 36 | **A+ Content** | 🟡 signal | no | A+ content documents in REJECTED status (an issue), or brand ASINs with no A+ content (an opportunity). | Content document, status, related ASINs; Warnings returned by the API (there is no dedicated rejection-reason field) | A+ Content API |
| 37 | **Video Content** | ⚪ none | no | No SP-API coverage for product videos.<br>_Limit: Listing (detail page) videos are not exposed. Only A+ media-library video assets have a status (NOT_APPROVED, AVAILABLE, …)._ | — | — |

**Needs another connection:** **Ad Suspension** needs the **Amazon Ads API**. That is a separate Login-with-Amazon consent per seller (`advertising::campaign_management`), with serving statuses such as `ADVERTISER_POLICING_SUSPENDED`, `AD_POLICING_SUSPENDED` and `ADVERTISER_PAYMENT_FAILURE`. Vendor Central would need a separate vendor authorization. Trademarks need an external API such as USPTO.

---

## 6. Case creation (hourly, plus immediately on account-status changes)

### 6.1 Finding lifecycle
```mermaid
stateDiagram-v2
  [*] --> review: low confidence OR type not auto-cased
  [*] --> open: explicit Amazon signal AND auto-case type
  review --> open: later becomes explicit (escalation)
  open --> case_created: Case upserted (finding id = external id)
  open --> linked_existing: an open Case for same store + type already exists → comment added
  case_created --> resolved: condition cleared → comment on case
  linked_existing --> resolved
  review --> resolved
  resolved --> [*]
```
- **One active finding per (store, type, subject)** is enforced by a partial unique index. Forty new claims make **one** case with forty items, not forty cases.
- New items on a finding whose case is still open become a **case comment**.
- New items on a finding whose case is **closed** retire that finding and start a fresh one, which gets a new case.

### 6.2 What goes on the Case
- **Subject:** `<case type>: <what happened>`. **Priority:** High / Medium / Low. **Account**, **Store__c** and the store's point-of-contact **Contact**, plus the "Custom" record type the app already uses.
- **Description:** what Amazon reported, the per-item list, the full Account Health snapshot, connection health, other active issues on the store, how the issue was detected, sources, limits, and the finding id. A **48 h EXPEDITE deadline** appears for deactivation and at-risk cases.
- **`Amazon_Evidence__c`:** the same data as JSON, for Flows and reports.

---

## 7. Safety measures

1. **Four independent switches** for Cases (`ENABLED`, `DRY_RUN=false`, `CUSTOMER_FACING`, `CREATE_CASES`). An unparseable value falls back to the safe default, never to "on".
2. **Dry run by default:** detection runs for real and is visible in `spapi_issue_findings`, `job_runs` and the job response (`cases_would_create`, plus titles), but there are zero Salesforce or Amazon writes.
3. **Pilot allowlist** of store ids.
4. **Caps:** cases per run, cases per store per day, stores per call, time budget per call.
5. **Idempotency everywhere:**
   - Amazon `NotificationId` is the inbox primary key.
   - The finding partial unique index stops duplicates.
   - Cases are upserted by `Amazon_Finding_Id__c`, so a crash between Salesforce and Postgres can't create a twin.
   - Connection events are upserted by `External_Id__c`.
   - Before creating a case, the scan looks for an existing open case on the same store and type, including people's own cases and paid service cases. If one exists it **links and comments** instead of duplicating.
6. **Fail closed:** if the duplicate check against Salesforce fails, no case is created; it is retried next run. After 5 failed attempts the finding stops retrying and shows in stats.
7. **Only explicit signals auto-case:** "low confidence" (inferred) findings never open a case on their own. The first scan of a store is a baseline: no finance history is imported and existing violations are review-only.
8. **One writer:** lease locks per job, plus one lease shared by everything that creates cases (hourly scan and the drain's fast path), with a re-check of each finding under that lease.
9. **No mass false alarms:**
   - Our own bad credentials (`invalid_client`) abort the run.
   - Transient errors only *degrade* a store; it takes N consecutive days to reach *lost*.
   - A source that failed never resolves findings it didn't evaluate.
10. **Read-only toward Amazon,** except creating subscriptions (not in dry run). No buyer PII is requested (no restricted data tokens).
11. **Secrets:** tokens never go to logs, Salesforce or snapshots. Errors pass through the existing redactor. The new tables are metadata-only in the admin data explorer (`inventory.ts`). The `jobs` API key scope is separate from the Salesforce scopes.
12. **Bounded Amazon load:** reports are requested at most daily per store and collected asynchronously. Listing pages and finance pages are capped. 429 and 5xx responses back off and retry twice.
13. **Retention:** snapshots and processed notifications are pruned after 90 days (the latest two of each kind are always kept for trend comparison).

---

## 8. Rollout plan

| Step | Switches | Exit criterion |
|---|---|---|
| 0. Amazon roles approved; sellers re-authorize | — | `ACCOUNT_STATUS_CHANGED` and listing types subscribable |
| 1. Apply migration 049, deploy | all off | nothing changes |
| 2. Dry run on 3–5 pilot stores | `ENABLED`, `ALLOWLIST` | a week of findings reviewed by the team; violation tiers calibrated |
| 3. SPN on for the pilot | `SPN_*`, `DRY_RUN=false` (no sync / cases yet) | notifications arrive, subscriptions active, DLQ empty |
| 4. Salesforce status sync | `CUSTOMER_FACING`, `SYNC_SALESFORCE` + SF fields/object/Flows created | Store__c fields filled, Lost alert tested by revoking a test seller |
| 5. Cases for the pilot | `CREATE_CASES`, low caps | cases correct and not duplicated for 2 weeks |
| 6. Widen | remove allowlist, raise caps gradually | — |

---

## 9. Verified facts and open questions

Verified 2026-11-20 against `developer-docs.amazon/sp-api` (the old `developer-docs.amazon.com` now redirects there), the official GitHub models repo, and the Ads API docs:

1. `ACCOUNT_STATUS_CHANGED`: **SQS**, payload `2021-01-01`, role Selling Partner Insights. The payload is `accountStatusChangeNotification.{previousAccountStatus,currentAccountStatus}`, with **no seller or marketplace id** and a camelCase envelope.
2. `LISTINGS_ITEM_ISSUES_CHANGE` (payload **2023-12-13**; 1.0 is being deprecated), `LISTINGS_ITEM_STATUS_CHANGE` and `BRANDED_ITEM_CONTENT_CHANGE` are **EventBridge only**, role Product Listing. *(This answers the old plan's open item: both destinations are needed, and we route EventBridge into the same SQS queue.)*
3. Envelope casing differs by type (camelCase vs PascalCase), so parsing is case-insensitive.
4. Grantless: `createDestination`, `getDestinations`, `getSubscriptionById`, `deleteSubscriptionById` (scope `sellingpartnerapi::notifications`). Seller-scoped: `createSubscription`, `getSubscription`.
5. Performance report fields as in §5.1–5.2. No per-violation impact level and no documented request-frequency limit.
6. `getAccount` exists (businessType, sellingPlan, business, primaryContact); role Account Information Service Provider or Finance and Accounting.
7. `searchListingsItems` supports `withIssueSeverity`, `withStatus` and `withoutStatus`; enforcement actions as in §5.3.
8. Finances v0 `GuaranteeClaimEventList` and `ChargebackEventList` exist; Finances 2024-06-19 `listTransactions` is the newer equivalent.
9. `GET_SELLER_FEEDBACK_DATA` exists, covers 1–3★ only, is TSV, and needs Selling Partner Insights or Amazon Fulfillment.
10. FBA storage: `GET_FBA_OVERAGE_FEE_CHARGES_DATA` carries `storage_limit_volume` and `storage_usage_volume`. There is **no API for capacity-increase requests.**
11. Not in any API: Brand Registry, trademarks, listing videos (only A+ media-library assets have a status), Vendor account health. A+ shows `REJECTED` but has no dedicated rejection-reason field.
12. **Authorization lifetime: the docs conflict.** One page says "reauthorize every 365 days"; the FAQ says an authorization is deactivated only if it is not renewed **and** has had no API calls for 365 days. There is **no notification** for revocation or expiry; it shows as `invalid_grant` or 403. The daily check keeps the grant in use, and the renewal reminder covers the strict reading.
13. SigV4 signing is no longer required (LWA token only).

**Still open, to confirm with a real connected seller:**
- The exact LISTINGS_ITEM_* payload (2023-12-13) and the shape of the EventBridge `detail`. The parser is tolerant, but take one sample before relying on notification items rather than the hourly listing scan.
- `ahrScore` type and range; the `REPORT_PROCESSING_FINISHED` payload version.
- Calibrate the violation-tier thresholds on 2–3 real accounts.
- Whether `GET_V2_SELLER_PERFORMANCE_REPORT` returns every marketplace when several marketplace ids are passed.
- Salesforce: whether `Case.Status = 'New'` and the "Custom" record type suit monitor cases, or whether a dedicated record type or queue is wanted.

---

## 10. Files in this branch

| File | What |
|---|---|
| `db/migrations/049_amazon_monitor.sql` | 10 additive tables: change history, health, events, subscriptions, inbox, report requests, snapshots, findings, job locks, job runs |
| `src/lib/server/amazon_monitor/config.ts` | env parsing, safe defaults, validation, switch helpers |
| `…/catalog.ts` | case types × coverage × sources × evidence (§5.5), Amazon targets |
| `…/manual.ts`, `trace.ts`, `changes.ts`, `tokens.ts`, `admin-view.ts` | admin manual check, step trace, change history, read-only tokens, admin read model |
| `…/spn-types.ts` | SPN type registry (destination, payload version, role), envelope parser |
| `…/performance.ts` | Account Health report normalizer, fulfilment model |
| `…/detectors.ts` | pure detection rules |
| `…/findings.ts` | finding merge / escalation rules |
| `…/case-builder.ts` | Case payload and description (360° context) |
| `…/connection-health.ts` | error classification, health transitions, renewal reminder |
| `…/spapi-client.ts` | SP-API calls (retry/backoff, grantless token) |
| `…/salesforce-sync.ts` | Store__c sync, event upsert, case upsert / link / comment |
| `…/connection-check.ts`, `issue-scan.ts`, `spn-drain.ts`, `jobs.ts`, `index.ts` | the three jobs, leases, run log, connect hook |
| `src/routes/api/jobs/[job]/+server.ts` | scheduler endpoint (Bearer `jobs` scope) |
| `src/routes/auth/spapi/callback/+server.ts` | +1 call: `onStoreConnected` (no-op unless enabled) |
| `scripts/jobs/driver.mjs` | Lambda / CLI driver that loops batches |
| `scripts/spn-setup.mjs` | one-time destination creation |
| `tests/unit/amazon-monitor*.test.ts`, `tests/admin/amazon_monitor_db.test.ts` | unit + DB integration tests |
