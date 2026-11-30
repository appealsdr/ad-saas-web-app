# Test plan and A–Z test script

What is tested, how to run it, and what is not covered yet. The manual, screen-by-screen cases stay in `QA_TEST_CASES.md` and the `AREA_*.md` guides.

## Levels

| Level | Checks | Salesforce | Command | Status |
|---|---|---|---|---|
| 1. Code gate | Type check, unit and database tests, build | none | part of `npm run test:local` | **available** |
| 2. Local smoke | Built app, customer happy path over HTTP | stand-in, on your machine | `npm run test:smoke` | **available** |
| 3. Salesforce A–Z | Full happy path against the sandbox | real sandbox, writes data | `npm run test:sf` | planned |
| 4. After deploy | New version live, dependencies reachable, read-only API check | read-only | in the deploy workflow | planned |

Levels 1 and 2 will also run in GitHub Actions before every deploy (planned).

## Run it locally

Needs Node 22+, `npm install`, and PostgreSQL's tools (`brew install postgresql@16`). No `.env`, credentials, Docker or running database.

```bash
npm run test:local                  # levels 1 and 2
npm run test:smoke                  # level 2 only: build, then smoke
npm run test:smoke -- --no-build    # level 2 against the existing ./build
```

Reports: `tests/smoke/report/smoke.md` and `smoke.json`; after a failure also `server.log`.

Exit code: `0` all passed, `1` a case failed or was skipped, `2` the run could not start.

### How the local run stays safe

- **Database:** a temporary Postgres cluster is created and deleted. `DATABASE_URL` and `.env` are ignored. `TEST_PG_URL` may point at another server only if it is on this machine.
- **Environment:** the app starts with a clean set of variables and an empty home folder, so no real keys or `~/.aws` credentials reach it.
- **Network:** outbound connections from the app are blocked and fail the run (SMK-29). One exception: sign-up looks up the website's DNS record.

## Level 2: local smoke cases

Source: `tests/smoke/cases.mjs`. Cases run in order; a case is skipped if one it depends on failed.

| ID | Case | Expected |
|---|---|---|
| SMK-01 | Sign-in page, scripts and styles | All load |
| SMK-02 | Salesforce connection check | Signed token accepted |
| SMK-03 | Signed-out visitor opens protected pages | Sent to sign-in |
| SMK-04 | Public API without a valid key; unsigned Stripe webhook | 401; 400 |
| SMK-05 | Sign-up with mismatched passwords | Rejected with a message |
| SMK-06 | New customer signs up | Confirmation email; nothing in Salesforce yet |
| SMK-07 | Sign-in before confirming email | Refused, new link sent |
| SMK-08 | Open confirmation link | Signed in, lands on dashboard |
| SMK-09 | Salesforce records after confirmation | Account and Contact created, linked, IDs saved |
| SMK-10 | Reuse confirmation link | Sent to sign-in |
| SMK-11 | Wrong password | Refused, no session |
| SMK-12 | Correct password | Signed in |
| SMK-13 | Add a store | Saved locally and as `Store__c` |
| SMK-14 | Dashboard | Loads |
| SMK-15 | Stores list | Loads |
| SMK-16 | Store page | Loads and shows the store |
| SMK-17 | Store services page | Loads |
| SMK-18 | Cases list | Loads |
| SMK-19 | Payments | Loads |
| SMK-20 | Account page | Loads and shows the user |
| SMK-21 | Help | Loads |
| SMK-22 | Feedback | Loads |
| SMK-23 | Open another account's store | 404, no name leaked |
| SMK-24 | Form post from another website | 403, nothing saved |
| SMK-25 | Salesforce down | Main pages and sign-in still work |
| SMK-26 | Staff sign-in with MFA | Sees the new account |
| SMK-27 | Sign-out | Old session no longer works |
| SMK-28 | Password reset by email | New password works, old one refused |
| SMK-29 | Run health | No server crashes, no outside connections |

### What level 2 does not prove

- **Salesforce accepts the data.** The stand-in checks the token signature and records what the app sends, but knows nothing about fields, validation rules, permissions or automations, and returns no rows for most queries. Pages are checked with empty Salesforce data.
- **Payments, files and Amazon.** Checkout, Stripe payment, contracts, required-file upload (S3), case detail, messages and the SP-API connection are not exercised.
- **The browser.** Requests are plain HTTP; client-side JavaScript is not run.
- **Upgrading a real database.** Migrations are applied to an empty database only.

## Level 3: Salesforce A–Z script (planned)

Runs against a **sandbox** only. Each step checks the app screen and the Salesforce record.

| ID | Step | Salesforce check |
|---|---|---|
| SF-01 | Connect | Login works and `Organization.IsSandbox` is true, otherwise stop |
| SF-02 | Register and confirm email | No records before confirmation |
| SF-03 | Onboarding | Account and Contact |
| SF-04 | Dashboard | — |
| SF-05 | Add a store | `Store__c` linked to the Account |
| SF-06 | Service catalog | Prices match the price book |
| SF-07 | Checkout with a Stripe test card, with webhook | — |
| SF-08 | Contract and payment | Records created, amounts match |
| SF-09 | Case view | Status and timeline match |
| SF-10 | Message and required-file upload | Message and file linked to the case |
| SF-11 | Payments page | Matches Salesforce |
| SF-12 | Staff view | Same account visible |
| SF-13 | Public API check | `scripts/api_v1_quick_check.py` |
| SF-14 | Sign out and clean up | `[SMOKE]` records deleted; leftovers listed |

Rules: sandbox only, records tagged `[SMOKE]`, Stripe test keys only, never writes in production.

Open questions before building it: which sandbox user may create and delete records, whether sandbox automations send real email, and the staging URL.

## Adding a case

1. Add it to `tests/smoke/cases.mjs` with the next free ID; list any cases it depends on in `needs`.
2. Add the row to the table above.
3. Break the feature on purpose once and confirm the case fails.
