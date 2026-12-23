-- Support notes lookups/counts by lead_id, chronological listing and IST date-range scans,
-- and team/owner scoped lead queries.
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_team_owner_created ON leads(team, owner_id, created_at DESC);
