-- Corrective backfill for 003_notes_content.sql, which mistakenly used
-- `WHERE content IS NOT NULL` instead of `WHERE content IS NULL`, leaving
-- pre-migration notes with NULL content.
-- Existing non-null content values are preserved untouched.
UPDATE notes SET content = body WHERE content IS NULL;
