# Store assistants and case assignment

## Roles
- `users.role = 'assistant'` (migration `053_store_assistants.sql`). An assistant is also an `account_contacts` row and,
  best effort, a Salesforce Contact on the account with Title **Assistant**.
- Created by an owner/admin: Store → Store Details → **Assistants** (new person, or attach an existing assistant), or
  from a case via **Reassign → New person**. The invite is an email with a one-time set-password link.

## What an assistant can do
- Sees only the stores they are attached to (`store_assistants`): read-only store page (no edit, no SP-API/SPN, no
  billing, no account contacts), store chat and store file uploads still work.
- Sees and works on only the Cases assigned to them (`case_assignments`): onboarding info, messages, files, status
  ("Notify technician"), reassigning to someone else on the store.
- No Dashboard, Accounts, Payments, Messages tab. Enforced centrally in `src/lib/server/assistants/guard.ts` (hook) and
  by `storeVisibleTo()` / `userMayWorkOnCase()` in the data layer.

## Case assignment
- A case with no row belongs to the store's point of contact (shown as "default"). Reassign on the case page; an
  optional note is posted in the case chat tagging the new assignee.
- Cases list: **Assigned to** column, **Assigned to** filter (Me / Delegated to others / a person; URL param `as`).
- Bell notifications for a case go to its assignee; others only get them when tagged.

## Mentions
- `@ Tag` in the editor inserts `<span class="mention" data-contact="<contact uuid>">`. On send the server records
  `message_mentions` and emails the tagged person (only people the store offers can be tagged).

## Salesforce setup (not done by the app)
1. No new field needed: the app uses the standard **`Case.ContactId`** (→ Contact). It writes it on every reassignment (best effort;
   failures are logged as `assistants.case_assignment`). Field name: `CASE_ASSIGNED_CONTACT_FIELD` in
   `src/lib/server/assistants/access.ts`.
2. Optional: a record-triggered Flow on change of `ContactId` that emails the new contact. The app already
   emails the new assignee itself (reassignment without a note) or via the mention email (reassignment with a note),
   so enable only one to avoid duplicates.
