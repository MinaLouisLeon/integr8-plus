# P48 — Each company pays for its own storage: charged at cost by default, its own Cloudflare account on request

**Status:** BUILT — 2026-12-15 (approved the same day, D1–D6 as recommended; migration 0028). Not yet run against real Cloudflare R2: only the local store in the suites.

## Goal

Each company pays for the file storage it uses, not Integr8.

- **By default (part A):** a company's files stay in Integr8's Cloudflare
  account, in the company's own bucket as today, and Integr8 charges each
  company what its bucket costs. Nothing changes for the company.
- **On request (part B):** a company that asks for it keeps its files in **its
  own Cloudflare account** and pays Cloudflare directly. Integr8 staff switch it
  on for that company only, from the staff app, and can switch it back.

## Scope

In:

- A monthly **storage statement** per company: what its bucket cost (stored
  GB-months and operations at Cloudflare's rates, with an optional margin), on
  the staff app, in a monthly list staff invoice from, and read-only on the
  company's own Billing screen.
- **Own Cloudflare account** for one company at a time: staff enter the
  company's account details in the staff app; the server keeps the key sealed,
  checks it works, sends new uploads there, copies the existing files over in
  the background, and checks every night that it still works.
- Going back to Integr8's account the same way.
- What a company-owned account means for allowances, metering, export, moving a
  company between servers, closing a company, and the setup guide.

Out:

- Anything with Expo (it stays shared, as the owner decided).
- Integr8 paying Cloudflare on a company's behalf or reselling Cloudflare plans.
- Other storage providers (S3, Google Cloud): R2 only, as today.
- Taking payment: Integr8 invoices outside the platform (P42); this phase gives
  the figures.

## Where things stand

- **One bucket per company** already: `<R2_BUCKET_PREFIX or integr8-<APP_ENV>>-<company id>`
  (`apps/api/src/media/r2.ts`, `tenant-storage.ts`), recorded in `tenant_storage`
  (`provider`, `bucket`). Every file row records its own `bucket`
  (`files.bucket`, `upload_intents.bucket`).
- **One account-level key** for every bucket: `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY`, `CLOUDFLARE_ACCOUNT_ID`, held by the API and worker
  only; clients get 5–15 minute presigned links for one object.
- **Metering** (`media/metering.ts`): nightly samples per company from the
  ledger, checked against Cloudflare's bucket analytics when
  `CLOUDFLARE_API_TOKEN` is set; Class A and B operation counts per bucket
  (`cloudflare-usage.ts`).
- **Allowances** per plan with an overage policy (`block` refuses uploads,
  `allow` records the overage); the staff app's "Over allowance" list adds up
  the days over, which is what Integr8 invoices above the allowance today.
- **A cost estimate** on the staff Storage screen (`projectCost` in
  `routes/v1/platform/storage.ts`, Cloudflare's published rates: $0.015 per
  GB-month, $4.50 per million Class A, $0.36 per million Class B), labelled
  "projected" and not used for billing.
- **Sealed secrets** already exist for ETA credentials
  (`apps/api/src/eta/credentials.ts`: AES-256-GCM, company and field bound in),
  the pattern part B follows.
- Exports, the purge and `transfer export|import` all read a company's files
  through `getStorage(tenantId)` and `tenant_storage`.

## Design

### Part A: the storage statement (the default)

1. **A month's cost per company**, computed from what is already measured:
   - stored: the company's daily samples added up as GB-months (the same
     byte-days the overage uses), at the storage rate;
   - operations: the bucket's Class A and B counts for the month from
     Cloudflare's analytics, at their rates (left at 0 and marked "not
     measured" when `CLOUDFLARE_API_TOKEN` is not set);
   - the **margin** (D2) added on top.
     Rates move from code constants to one reviewed table (`storage_rates`, with
     a `valid_from` date), so last month's statement keeps last month's rates.
2. **What is charged** depends on D1: every GB at cost, or only above the plan's
   allowance (today's overage).
3. **A month closes** on the 2nd (worker task `storage.statements`): each
   company's statement is written once to `storage_statements` (company, month,
   GB-months, operations, rates used, margin, amount in USD and in the
   company's currency at a rate staff enter for the month). A closed
   statement never changes; a correction is a new line.
4. **Screens:** staff app, Storage → **Statements** (a month, every company, a
   total, CSV download for invoicing) and the company page's Storage panel (this
   month so far, past months). The company's own desktop Billing screen
   (read-only) shows its storage line for the last closed month and this month
   so far.
5. Test companies are left out, as from billing today. Companies on their own
   account (part B) get no statement.

### Part B: the company's own Cloudflare account (on request)

**Setting it up (staff, in the staff app, full session only, a reason required):**

1. The company makes a Cloudflare account with R2 switched on (it needs a
   payment card there), and, as the staff app's instructions say (D4):
   - creates a bucket with the name the staff app gives it;
   - pastes the CORS rules the staff app shows into that bucket's settings;
   - makes an **R2 API token for that bucket only**, with Object Read & Write;
   - optionally makes an **Account Analytics: Read** token, so Integr8 can check
     its figures.
2. Staff enter the account id, the bucket name, the key id and secret (and the
   analytics token, the jurisdiction if EU) on the company page → Storage →
   **Use the company's own Cloudflare account**.
3. The server **checks before saving**: writes, reads, lists and deletes a small
   test object, and confirms the CORS rules answer for the apps' origins. Any
   failure is shown in words ("the key cannot write to this bucket") and nothing
   changes.
4. The key and secret are **sealed** (`STORAGE_CREDENTIALS_KEY`, AES-256-GCM,
   company and field bound in, like ETA credentials) in a new
   `tenant_storage_accounts` row; never returned to any client, never logged,
   never sent to the AI tools. Staff see only the account id, bucket, the last
   4 characters of the key id, and when it was last checked.

**Switching (no downtime):**

5. From the moment it is saved, **new uploads go to the company's bucket**
   (`tenant_storage` points at it, `owner = 'company'`).
6. A worker task (`storage.move`) **copies the existing files** from Integr8's
   bucket into the company's, a batch at a time, checking each copy's size and
   ETag, and moves each file row's `bucket` when its copy is confirmed. Reads
   follow each file's own `bucket`, so files open throughout. When every file
   is across, Integr8's bucket for the company is emptied and deleted. Progress
   shows on the company page.
7. **Going back** to Integr8's account is the same in reverse (staff, a reason):
   a new Integr8 bucket, uploads there, the worker copies back, then the
   company's key is deleted from the server (its bucket is left to the company).

**Living with it:**

8. **Every night** the worker checks the key still works (the same test object).
   If it fails: staff are alerted on the dashboard, the company's owners and
   admins get an email, and uploads answer 503 `storage_unavailable` with a
   plain message, while everything already on the phones keeps working offline.
   Files already stored cannot be opened until it is fixed. Staff can **replace
   the key** at any time (checked the same way).
9. **Metering** still counts the company's bytes from the ledger (the app needs
   it for its screens); the check against Cloudflare uses the company's
   analytics token when given, and is "not available" otherwise.
10. **Allowances**: D3.
11. **Export** of a company's data reads its files from its own bucket as now.
12. **Moving a company between servers** (`transfer`): the archive carries the
    files as now; the account details are **not** in the archive (they are a
    credential); on the new server the company starts on Integr8's account and
    staff enter the details again if it should stay on its own.
13. **Closing a company**: the purge deletes every file the company stored in
    its own bucket (the same promise as today), but never the bucket or the
    company's Cloudflare account, which are the company's; then the key is
    deleted from the server.
14. **The developer MCP server and the onboarding tool never see or set** these
    details: the routes are full-session only, so a company's storage key never
    passes through an AI tool.

### What the company is told

A short page in the help library (`storage_own_account`) and a printable
instruction sheet from the staff app: what they create, what it costs them, that
their card failing or their token being deleted stops uploads and file viewing
until fixed, and that Integr8 cannot recover files they delete themselves.

## Decisions for the owner

**Answered 2026-12-15: all six as recommended.** D1 (a) every GB and operation at
cost; D2 (b) a margin per plan, 0 % to start; D3 (a) no allowance on the company's own
account; D4 (a) the company creates the bucket and a token for it only; D5 (a) copy the
existing files across; D6 (a) refuse uploads and tell staff and owners when the key fails.

- **D1: What does part A charge for?**
  - (a) Every GB and operation, at cost (plus the margin): the plan's storage
    allowance is no longer free storage, only a limit.
  - (b) Only what is above the plan's allowance, as the overage today, but at
    cost instead of a fixed overage price.
  - (c) A fixed price per GB above the allowance, as today; the statement only
    shows what it cost Integr8.
  - **Recommendation: (a)**: it is exactly "each company pays its own storage",
    and the allowance stays useful as a safety limit (`block`) against a
    runaway upload.

- **D2: A margin on top of Cloudflare's cost?**
  - (a) None: exactly Cloudflare's price.
  - (b) A percentage set per plan (0 % by default).
  - **Recommendation: (b)** with 0 % to start: no change of price unless you set
    one, and room for one later without code.

- **D3: Allowances for a company on its own account?**
  - (a) None: it pays Cloudflare, so nothing is refused for size.
  - (b) The plan's allowance still applies.
  - **Recommendation: (a)**, with the per-file size limit (`MEDIA_MAX_BYTES`)
    kept, since it protects the apps rather than the bill.

- **D4: Who creates the bucket and sets its CORS rules?**
  - (a) The company, following the staff app's sheet; the token is limited to
    that one bucket (Object Read & Write).
  - (b) Integr8: the company gives an account-wide Admin token, the server
    creates the bucket and sets CORS itself.
  - **Recommendation: (a)**: the key Integr8 holds can only touch the company's
    files, never the rest of its Cloudflare account. The check in step 3 catches
    a missing CORS rule before anything changes.

- **D5: Copy existing files when switching, or start fresh?**
  - (a) Copy everything across in the background (steps 6–7).
  - (b) Leave old files in Integr8's bucket (still charged to the company by
    part A) and send only new ones to the company's account.
  - **Recommendation: (a)**: one place for a company's files, and part A stops
    for it completely.

- **D6: What happens when the company's key stops working?**
  - (a) Uploads are refused with a clear message; staff and the company's
    owners are told at once (step 8).
  - (b) Uploads fall back to Integr8's bucket until it is fixed, then are moved.
  - **Recommendation: (a)**: (b) would quietly put the company's files back on
    Integr8's bill and make the fix harder to notice.

## Tasks (in commit order)

1. `feat(db)`: migration **0028**: `storage_rates` (seeded with today's rates),
   `storage_statements`, `tenant_storage.owner` (`integr8` | `company`),
   `tenant_storage_accounts` (sealed key, account id, bucket, endpoint, last
   check, status), `storage_moves` (progress); plans gain `storage_margin_pct`
   (D2). Schema-invariant suite and the data export's table list updated.
2. `feat(api)`: part A: statements computed and closed by the worker
   (`storage.statements`), `GET /v1/platform/storage/statements?month=` (+ CSV),
   the company page's storage figures, the company's own billing answer gains
   its storage line (additive), `projectCost` reads `storage_rates`.
3. `feat(api)`: part B: `STORAGE_CREDENTIALS_KEY` (config check refuses
   production without it once a company account exists), sealing,
   `PUT`/`DELETE /v1/platform/companies/{id}/storage/account` (full session,
   reason, audited, the check in step 3), the storage layer opening a company's
   bucket with its own key, `storage.move` and the nightly check, 503
   `storage_unavailable`, purge, export and transfer as designed. Integration
   tests against the R2 test account (`R2_TEST_*`) where they exist.
4. `feat(desktop)`: staff app: Storage → Statements, the company page's Storage
   panel (statements, own account: set, check, replace, go back, move progress,
   the instruction sheet); company app: the storage line on Billing. Strings in
   English and Arabic.
5. `docs`: `docs/media/README.md`, `docs/platform/README.md`, the help article,
   setup guide (`STORAGE_CREDENTIALS_KEY` in Stage 4, Markdown and HTML,
   `pnpm guide:check`), `deploy/.env.example`, `MEMORY.md`, this file and
   `plan/README.md`.

## Exit criteria

- [x] A month's statement for a company equals its GB-months and operations at
      the rates of that month, plus the margin, and never changes once closed.
- [x] Staff can download every company's statements for a month as CSV.
- [x] A company's own Billing screen shows its storage line.
- [x] Saving a company's own account with a wrong key, a wrong bucket or missing
      CORS changes nothing and says why.
- [x] After saving, new uploads land in the company's bucket, old files are
      copied across while still opening, and Integr8's bucket for the company is
      deleted when the copy is done.
- [x] Going back moves every file to a new Integr8 bucket and deletes the key
      from the server.
- [x] The key is never in an API answer, a log, an export, a transfer archive or
      anything the developer MCP server can read (tests).
- [x] A key that stops working refuses uploads with 503 `storage_unavailable`,
      alerts staff and emails the company's owners.
- [x] Closing a company on its own account deletes its files there, not its
      bucket.
- [x] Docs, the setup guide and `pnpm guide:check` pass.

Proven by `apps/api/src/media/company-storage.integration.test.ts` and
`statements.test.ts` on the local store, and by the staff app's
`company-storage.test.tsx`. Still to check on a real server: an R2 account of a
company's own (the endpoint per jurisdiction, the CORS preflight, the analytics
token) and a move of real files.
