# Incident Reports

## Incident 1: Late-night leads missing from daily summary

- **Reported symptom:** Leads that arrive late at night are missing from the next morning's 9:00 AM IST summary email.
- **Investigation:** Inspected `server/lib/digest.js` and the production notes in `README.md`. The `README.md` noted that the API runs on AWS Lambda in `ap-south-1` (Mumbai) and assumed the server clock is in IST. I reproduced `digestWindow(new Date('2025-05-02T03:30:00.000Z'))` (9:00 AM IST on May 2) under both `TZ=Asia/Kolkata` and `TZ=UTC`:
  - Under `TZ=Asia/Kolkata`: `start = 2025-04-30T18:30:00.000Z` (May 1 00:00:00.000 IST), `end = 2025-05-01T18:29:59.999Z` (May 1 23:59:59.999 IST).
  - Under `TZ=UTC`: `start = 2025-05-01T00:00:00.000Z` (**May 1 05:30:00.000 IST**), `end = 2025-05-01T18:29:59.999Z` (May 1 23:59:59.999 IST).
- **Actual root cause:** In `server/lib/digest.js`, `start` was constructed with `new Date(`${ymd}T00:00:00`)` without an explicit timezone offset, relying on the host OS timezone being IST. AWS Lambda always runs in UTC by default regardless of AWS region (`ap-south-1`). Meanwhile, `end` explicitly included `+05:30`. As a result, every lead created between **00:00:00.000 IST and 05:29:59.999 IST** (18:30:00Z–23:59:59.999Z of the previous UTC day) fell before `start` and was excluded from the summary. Because a developer laptop in India runs in IST, the bug stayed hidden locally.
- **Files modified:**
  - `server/lib/digest.js`
- **Fix implemented:**
  - Extracted a shared `istDayWindow(date)` helper that computes the IST calendar date (`YYYY-MM-DD`) and constructs both bounds using explicit `+05:30` offsets (`${ymd}T00:00:00.000+05:30` and `${ymd}T23:59:59.999+05:30`), making the calculation completely independent of the host timezone.
  - Updated `digestWindow(now)` to delegate to `istDayWindow(new Date(now.getTime() - DAY_MS))`.
  - Switched `runDigest` to a half-open UTC range (`created_at >= start AND created_at < nextStart`) to avoid sub-millisecond boundary gaps.
- **Regression test added:** `test/digest.test.js`
  - Runs `digestWindow` and `runDigest` in a child process with `TZ=UTC` (simulating AWS Lambda) to verify the exact UTC bounds for `2025-05-01` IST.
  - Verifies boundary timestamps (`Apr 30 23:59:59.999 IST` excluded, `May 01 00:00:00.000 IST`, `02:15 IST`, `05:29:59.999 IST`, `12:00 IST`, `23:59:59.999 IST` included, `May 02 00:00:00.000 IST` excluded).
  - Verifies year/month rollover (`2025-01-01 09:00 IST` summarizes `2024-12-31`).
- **Verification:** Before the fix, 2 of 3 tests in `test/digest.test.js` failed under `TZ=UTC` (`start` was `'2025-05-01T00:00:00.000Z'` instead of `'2025-04-30T18:30:00.000Z'`, and `runDigest` returned `2` leads instead of `5`). After the fix, all 3 tests pass.

---

## Incident 2: "Leads today" counter sometimes resets to zero on the live site

- **Reported symptom:** The "Leads today" counter on the Dashboard occasionally drops back to zero on the live site while working correctly on a developer's laptop.
- **Investigation:** Inspected `server/app.js` and `web/src/Dashboard.jsx`. `GET /api/stats` returned an in-memory closure variable `leadsToday` initialized to `0` inside `createApp()`, incremented inside `POST /api/leads`, and reset when `clock().toDateString() !== counterDay`.
- **Actual root cause:** Storing the counter in process memory breaks in serverless/multi-instance deployments. AWS Lambda runs multiple concurrent instances and freezes/recycles idle ones; any cold start starts at `0`, and any request routed to a different instance only sees leads submitted to that specific instance. Additionally, `counterDay` used `clock().toDateString()` (host local timezone rather than IST) and never rolled over on `GET /api/stats` if no new lead had arrived yet.
- **Files modified:**
  - `server/app.js`
- **Fix implemented:**
  - Removed the in-memory `leadsToday` and `counterDay` variables from `createApp()`.
  - Updated `GET /api/stats` to compute `leadsToday` directly from SQLite (`SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?`) using `istDayWindow(clock())` so the count is persistent, shared across all instances, and accurately aligned to IST day boundaries even when no new lead has arrived after midnight.
  - Updated `POST /api/leads` to write `created_at` using `clock().toISOString()` (same UTC ISO-8601 format as the schema default) so injected clocks work deterministically.
- **Regression test added:** `test/stats.test.js`
  - Starts two independent `createApp` instances sharing the same SQLite database; submits a lead on instance A and verifies instance B reports `leadsToday: 1`.
  - Pre-populates yesterday's and today's leads, starts a brand-new app instance (simulating cold start), and verifies `leadsToday` reflects only today's IST leads (`2`).
  - Advances the clock past IST midnight (`2025-05-01T18:30:00.000Z`) with no new submissions and verifies `leadsToday` drops from `1` to `0`.
- **Verification:** Before the fix, all 3 tests in `test/stats.test.js` failed (`0 !== 1`, `0 !== 2`, `0 !== 1`). After the fix, all 3 tests pass. Because the counter reads from persisted rows, deduplicated submissions (Incident 6) also never double-count.

---

## Incident 3: Leads list takes several seconds to load with a few hundred leads

- **Reported symptom:** Loading the leads list takes several seconds once there are a few hundred leads in the database.
- **Investigation:** Inspected `GET /api/leads` in `server/app.js` and the schema in `server/migrations/`. The route executed one `SELECT * FROM leads ...` query and then ran up to two additional queries per row inside `.map()`: one query to `users` for `owner_name` and one `SELECT COUNT(*) FROM notes WHERE lead_id = ?` query. In addition, there were no secondary indexes on `notes(lead_id)` or `leads(created_at)`.
  - Instrumented `db.prepare` in a test with 400 leads (matching `server/seed.js`). The baseline endpoint executed **669 SQL queries** (`1` auth lookup + `1` leads scan + `267` owner lookups + `400` note count queries). With ~10 ms network round trips against a hosted SQLite service, that produces ~6.7 seconds of latency per page load.
- **Actual root cause:** A classic N+1 query pattern in `GET /api/leads`, compounded by missing indexes on `notes(lead_id)` and `leads(created_at)`.
- **Files modified:**
  - `server/app.js`
  - `server/migrations/004_performance_indexes.sql` (new)
- **Fix implemented:**
  - Replaced the per-row query loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and a `LEFT JOIN` against a grouped subquery (`SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id`) with `COALESCE(note_counts.count, 0) AS notes_count`.
  - Added migration `004_performance_indexes.sql` creating:
    - `idx_notes_lead_id` on `notes(lead_id)` (covers note counting and speeds up lead detail notes lookup)
    - `idx_leads_created_at` on `leads(created_at DESC)` (avoids sorting temp B-trees and covers `/api/stats` and `/api/internal/digest` date-window queries)
    - `idx_leads_team_owner_created` on `leads(team, owner_id, created_at DESC)` (supports team/owner scoped lead queries)
- **Regression test added:** `test/performance.test.js`
  - Seeds 400 leads with mixed teams, owners, unassigned rows, and 0–2 notes each.
  - Instruments `db.prepare` and asserts `GET /api/leads` runs at most 2 SQL statements total (`requireUser` + 1 leads query), and verifies `owner_name`, `notes_count`, and descending `created_at` order match the original contract.
  - Verifies `idx_notes_lead_id` and `idx_leads_created_at` exist in `sqlite_master`.
- **Verification:** Before the fix, `test/performance.test.js` failed with `669` SQL queries and missing indexes. After the fix, `GET /api/leads` executes **2 SQL queries total** (1 for auth, 1 for the entire 400-lead list — a 334x reduction in round trips, ~20 ms vs ~6.7 s at 10 ms/query). `EXPLAIN QUERY PLAN` confirms:
  - `SCAN notes USING COVERING INDEX idx_notes_lead_id`
  - `SCAN leads USING INDEX idx_leads_created_at`
  - `SEARCH users USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN`
  - Stats/digest: `SEARCH leads USING COVERING INDEX idx_leads_created_at (created_at>? AND created_at<?)`

---

## Incident 4: Sales manager can see leads belonging to the Accounts team

- **Reported symptom:** A sales manager can view leads belonging to the Accounts team.
- **Investigation:** Audited `server/lib/access.js` and every route in `server/app.js` that accesses lead data:
  1. `leadScope(user)` returned `{ where: '1 = 1', params: [] }` for both `admin` and `manager`, contradicting its own documented rule (`manager - every lead in their team`).
  2. `GET /api/leads/:id` queried `SELECT * FROM leads WHERE id = ?` with **no authorization check at all**, allowing any signed-in user (manager or member) to read any lead and its notes directly by ID (IDOR).
  3. `POST /api/leads/:id/notes` queried `SELECT id FROM leads WHERE id = ?` with **no authorization check at all**, allowing any signed-in user to post notes to leads outside their scope.
  4. `leadScope(user)` fell through to the `member` filter for unknown roles instead of failing closed.
- **Actual root cause:** Over-permissive role scoping in `leadScope` for `manager`, plus missing server-side authorization checks on both single-lead endpoints (`GET /api/leads/:id` and `POST /api/leads/:id/notes`).
- **Files modified:**
  - `server/lib/access.js`
  - `server/app.js`
- **Fix implemented:**
  - Updated `leadScope(user)` so:
    - `admin` sees all leads (`1 = 1`)
    - `manager` sees only leads in their team (`leads.team = ?`)
    - `member` sees only leads in their team assigned to them or unassigned (`leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`)
    - any unknown role fails closed (`1 = 0`)
  - Enforced `leadScope(req.user)` in the SQL `WHERE` clause of both `GET /api/leads/:id` and `POST /api/leads/:id/notes`. Requests for leads outside the user's scope return `404` without exposing any lead data or confirming the record exists.
- **Regression test added:** `test/access.test.js`
  - Verifies admin sees all leads, sales manager sees only `sales` leads, and accounts manager sees only `accounts` leads in `GET /api/leads`.
  - Verifies sales manager gets `404` (no leaked fields, no created note) when calling `GET /api/leads/:id` or `POST /api/leads/:id/notes` on an `accounts` lead.
  - Verifies member cannot read or post notes to another owner's lead or another team's lead by ID, while keeping access to own and unassigned same-team leads.
  - Verifies `leadScope` fails closed for unknown roles and unauthenticated requests return `401`.
- **Verification:** Before the fix, 4 of 5 tests in `test/access.test.js` failed (sales manager saw lead `4` from Accounts, got `200` on direct ID access, member got `200` on manager's lead, unknown role returned member scope). After the fix, all 5 tests pass.

---

## Incident 5: Lead notes become empty after the latest database migration

- **Reported symptom:** After the latest database migration (`003_notes_content.sql`), notes on existing leads show up empty.
- **Investigation:** Reviewed all three migrations in `server/migrations/` and checked `server/seed.js` and `GET /api/leads/:id`:
  - `002_notes.sql` created `notes` with `body TEXT NOT NULL`.
  - `003_notes_content.sql` added `content TEXT` (initialized to `NULL` for all existing rows) and then ran:
    ```sql
    UPDATE notes SET content = body WHERE content IS NOT NULL;
    ```
  - `GET /api/leads/:id` selects `notes.content AS text`, so every pre-003 note returned `text: null` and rendered blank in the UI.
  - Additionally, `server/seed.js` ran `migrate(db)` first and then inserted sample notes specifying only `body`, leaving freshly seeded notes with `content = NULL`.
- **Actual root cause:** Inverted `NULL` predicate in `003_notes_content.sql` (`WHERE content IS NOT NULL` instead of `WHERE content IS NULL`). Because newly added columns default to `NULL`, zero pre-migration rows were backfilled.
- **Files modified:**
  - `server/migrations/005_backfill_notes_content.sql` (new)
  - `server/seed.js`
  - (`server/migrations/003_notes_content.sql` was **not** modified because it has already been applied in production.)
- **Fix implemented:**
  - Added corrective migration `005_backfill_notes_content.sql`:
    ```sql
    UPDATE notes SET content = body WHERE content IS NULL;
    ```
    This safely upgrades any database that already ran `001`–`003`, restores `content` from `body` for all blank rows, and leaves rows that already have non-null `content` untouched.
  - Updated `server/seed.js` to populate both `body` and `content` when inserting sample notes.
- **Regression test added:** `test/migrations.test.js`
  - Stages migrations `001`–`002` in a temp directory, inserts a pre-003 note with `body`, applies `003`, asserts `content` is `NULL` (reproducing the production bug), inserts a post-003 note with distinct `content`, and runs the real migrations directory.
  - Verifies the pre-003 note's `content` and `body` both equal the original note text, the post-003 note's `content` is not overwritten, and `GET /api/leads/:id` returns the preserved text.
- **Verification:** Before the fix, both tests failed with `content === null`. After the fix, both tests pass. Smoke-testing `npm run seed` against a fresh temp DB confirmed `400` leads, `399` notes, and `0` notes with `NULL` content.

---

## Incident 6: Some users receive duplicate thank-you messages and duplicate leads

- **Reported symptom:** Some people receive the thank-you email twice and their lead appears twice in the leads list, especially on slow mobile connections where users tap Send multiple times.
- **Investigation:** Inspected `server/migrations/001_init.sql`, `POST /api/leads` in `server/app.js`, `server/lib/mailer.js`, and `web/src/EnquiryForm.jsx`:
  1. `leads.submission_id` had no `UNIQUE` constraint or index.
  2. `POST /api/leads` never checked for or handled duplicate `submission_id` values.
  3. `await mailer.send(...)` executed **before** `INSERT INTO leads`. Because email sending is asynchronous (`delayMs: 25` locally, longer in production), concurrent or retried requests could all send emails before any insert completed — and even a DB constraint alone would not prevent duplicate emails if mail ran first.
  4. `web/src/EnquiryForm.jsx` did not disable the submit button or guard against double-submit while a request was in flight.
- **Actual root cause:** Missing database-level uniqueness on `submission_id`, lack of idempotency handling in `POST /api/leads`, sending the thank-you email before atomically inserting the lead, and no double-submit guard in the enquiry form UI.
- **Files modified:**
  - `server/migrations/006_unique_submission_id.sql` (new)
  - `server/app.js`
  - `web/src/EnquiryForm.jsx`
- **Fix implemented:**
  - Added migration `006_unique_submission_id.sql` creating a partial unique index:
    ```sql
    CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
    ON leads(submission_id)
    WHERE submission_id IS NOT NULL;
    ```
    This enforces strict idempotency for every non-null `submission_id` while still allowing legacy callers that omit `submission_id`.
  - Updated `POST /api/leads` to normalize `submission_id`, **insert into `leads` first** (atomically claiming the `submission_id` via SQLite's unique index across concurrent requests and multiple Lambda instances), catch `UNIQUE constraint failed` on `submission_id` and return `200 { id, duplicate: true }` without sending an email, and dispatch `mailer.send()` only after the insert succeeds.
  - Added `submitting` state and `disabled={submitting}` in `web/src/EnquiryForm.jsx` as defense-in-depth, keeping the same `submissionId` if a network error occurs so manual retries deduplicate safely.
- **Regression test added:** `test/idempotency.test.js`
  - Verifies repeated sequential requests with the same `submission_id` produce 1 lead and 1 email (`201`, then `200 { duplicate: true }`).
  - Verifies 5 concurrent requests with the same `submission_id` produce exactly 1 lead (`201`), 4 deduplicated responses (`200`), 1 email in `outbox`, and `leadsToday === 1`.
  - Verifies distinct `submission_id` values and omitted `submission_id` values still create separate leads and emails.
  - Verifies SQLite rejects duplicate non-null `submission_id` inserts at the DB level.
- **Verification:** Before the fix, 3 of 4 tests failed (concurrent submissions created `5` leads instead of `1`, sequential retry returned `201`, and the DB allowed duplicate `submission_id`). After the fix, all 4 tests pass.
- **Deployment & tradeoff note:** If an existing production database already contains duplicate non-null `submission_id` rows from before this fix, operators should inspect and resolve those duplicates before applying `006_unique_submission_id.sql` (this migration intentionally does not delete customer data automatically). Also, because the email is sent after the DB insert commits, a rare crash or mail-provider outage between insert and send could leave the lead saved without an email; guaranteed retryable delivery would use a background outbox queue if needed in a future iteration.

---

## Additional Compatibility Fix

- Updated `"test"` script in `package.json` from `"node --test test/"` to `"node --test"` because Node.js v22.24.0 throws `MODULE_NOT_FOUND` when given a directory path with `node --test test/`. With `"node --test"`, `npm test` discovers and runs all tests cleanly per the `README.md`.
