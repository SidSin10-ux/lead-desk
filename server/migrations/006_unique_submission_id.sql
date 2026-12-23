-- Enforce idempotency for lead submissions that include a submission_id.
-- Partial unique index preserves compatibility with legacy callers omitting submission_id (NULL).
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads(submission_id)
WHERE submission_id IS NOT NULL;
