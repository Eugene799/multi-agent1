/**
 * One row for each charged model-backed build. Older unrefunded charges for
 * the same project are marked superseded when a newer model build is charged.
 */
export const BUILD_CREDIT_CHARGES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS build_credit_charges (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  stripe_livemode INTEGER NOT NULL,
  spent_from TEXT NOT NULL CHECK (spent_from IN ('plan', 'pack')),
  created_at TEXT NOT NULL,
  refunded_at TEXT,
  superseded_at TEXT
)`;

export const BUILD_CREDIT_CHARGES_INDEX_SQL = `CREATE INDEX IF NOT EXISTS build_credit_charges_project_idx
  ON build_credit_charges (workspace_id, project_id, refunded_at, superseded_at, created_at DESC)`;
