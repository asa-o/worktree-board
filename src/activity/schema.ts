export const activitySchema = `
CREATE TABLE hook_namespace (salt TEXT NOT NULL) STRICT;
INSERT INTO hook_namespace VALUES (lower(hex(randomblob(32))));
CREATE TABLE events (
  seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL, session_key TEXT NOT NULL, parent_key TEXT, ordinal INTEGER NOT NULL,
  turn_ref TEXT, worktree_id TEXT NOT NULL REFERENCES worktrees(id),
  kind TEXT NOT NULL, observed_at TEXT NOT NULL, received_at TEXT NOT NULL, held TEXT
) STRICT;
CREATE INDEX activity_history ON events(worktree_id, observed_at, seq);
CREATE INDEX latest_activity ON events(source, observed_at, seq);
CREATE INDEX session_turn ON events(source, session_key, turn_ref);
CREATE TABLE bindings (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, session_key TEXT NOT NULL, parent_key TEXT,
  worktree_id TEXT NOT NULL REFERENCES worktrees(id), started_at TEXT NOT NULL, ended_at TEXT,
  last_at TEXT NOT NULL, ordinal INTEGER NOT NULL, state TEXT NOT NULL, turn_ref TEXT
) STRICT;
CREATE UNIQUE INDEX current_binding ON bindings(source, session_key) WHERE ended_at IS NULL;
CREATE INDEX session_history ON bindings(source, session_key, id);
CREATE INDEX activity_places ON bindings(worktree_id, id);
`;

// 実際の編集先を指定した応答では、以後もフックから届く起動元を照合する。
export const turnTargetSchema = `
ALTER TABLE bindings ADD COLUMN hook_worktree_id TEXT REFERENCES worktrees(id);
ALTER TABLE bindings ADD COLUMN target_at TEXT;
`;
