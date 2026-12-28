CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  author_handle TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  pack_hint TEXT NOT NULL,
  scenario_json TEXT NOT NULL,
  replay_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected'))
);
CREATE INDEX IF NOT EXISTS idx_submissions_status_created ON submissions(status, created_at);
