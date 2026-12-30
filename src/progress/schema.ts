export const progressSchema = `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repositories(id),
  revision INTEGER NOT NULL, closed_at TEXT
) STRICT;
CREATE TABLE task_worktrees (
  id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  worktree_id TEXT NOT NULL REFERENCES worktrees(id), role TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, reason TEXT,
  last_revision INTEGER, observation_id INTEGER REFERENCES observations(id)
) STRICT;
CREATE UNIQUE INDEX primary_task ON task_worktrees(worktree_id) WHERE ended_at IS NULL;
CREATE INDEX task_places ON task_worktrees(task_id, id);
CREATE TABLE reports (
  seq INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
  task_id TEXT REFERENCES tasks(id), worktree_id TEXT NOT NULL REFERENCES worktrees(id),
  source TEXT NOT NULL, session_key TEXT, turn_ref TEXT, reported_at TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)), revision INTEGER,
  status TEXT NOT NULL, reason TEXT, decision TEXT, resolved_at TEXT,
  adopted_from TEXT REFERENCES reports(request_id),
  UNIQUE(task_id, revision)
) STRICT;
CREATE INDEX place_reports ON reports(worktree_id, seq);
CREATE INDEX report_turn ON reports(source, session_key, turn_ref);
CREATE UNIQUE INDEX adopted_once ON reports(adopted_from) WHERE adopted_from IS NOT NULL;
CREATE INDEX turn_origin ON events(source, turn_ref, kind);
-- 場所の登録終了は、その時点の作業版を固定する。他の場所で続く作業自体は閉じない。
CREATE TRIGGER finish_link AFTER UPDATE OF ended_at ON worktrees WHEN NEW.ended_at IS NOT NULL BEGIN
  UPDATE task_worktrees SET ended_at=NEW.ended_at, reason='ended',
    last_revision=(SELECT revision FROM tasks WHERE id=task_id)
  WHERE worktree_id=NEW.id AND ended_at IS NULL;
END;
`;

// 完了時の observation_id は、手動で保管してから取り消しても保持する。
export const archiveSchema = `
ALTER TABLE task_worktrees ADD COLUMN archive_observation_id INTEGER REFERENCES observations(id);
ALTER TABLE task_worktrees ADD COLUMN archive_digest TEXT;
CREATE INDEX place_links ON task_worktrees(worktree_id, id);
`;
