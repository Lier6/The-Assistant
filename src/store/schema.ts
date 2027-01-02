export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_title TEXT NOT NULL,
  worker_name TEXT NOT NULL,
  status TEXT NOT NULL,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  summary TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  decision TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hitl_queue (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  handoff_id TEXT REFERENCES handoffs(id) ON DELETE SET NULL,
  -- Allowed statuses: 'pending' | 'approved' | 'rejected' | 'paused' | 'expired'
  status TEXT NOT NULL,
  reason TEXT NOT NULL,
  discord_channel_id TEXT,
  discord_message_id TEXT,
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  level TEXT NOT NULL,
  event_type TEXT NOT NULL,
  message TEXT NOT NULL,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_cooldowns (
  group_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('429_rate_limit', 'quota_exhausted', 'usage_threshold')),
  cooldown_until_ms INTEGER NOT NULL,
  reset_hint TEXT,
  consecutive_hits INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_queue (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  prompt TEXT NOT NULL,
  workdir TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'plan',
  source TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_hitl', 'completed', 'failed', 'cancelled')),
  result_summary TEXT,
  last_error TEXT,
  thread_id TEXT,
  channel_id TEXT,
  conversation_id TEXT,
  progress_message_id TEXT,
  isolation_mode TEXT,
  worktree_id TEXT,
  worktree_branch TEXT,
  worktree_path TEXT,
  harness TEXT,
  per_harness_worktree INTEGER,
  requested_tier TEXT,
  preferred_model TEXT,
  split_strategy TEXT,
  resume_after_ms INTEGER,
  quota_resumes INTEGER,
  review TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  discord_channel_id TEXT NOT NULL UNIQUE,
  workdir TEXT NOT NULL,
  busy_input_mode TEXT NOT NULL DEFAULT 'queue' CHECK (busy_input_mode IN ('queue', 'steer')),
  default_mode TEXT NOT NULL DEFAULT 'turbo' CHECK (default_mode IN ('plan', 'accept-edits', 'turbo')),
  default_tier TEXT NOT NULL DEFAULT 'medium' CHECK (default_tier IN ('auto', 'fast', 'low', 'medium', 'high')),
  isolation_mode TEXT NOT NULL DEFAULT 'none' CHECK (isolation_mode IN ('none', 'worktree')),
  default_harness TEXT NOT NULL DEFAULT 'auto' CHECK (default_harness IN ('auto', 'agy', 'claude', 'codex')),
  preferred_model TEXT,
  split_strategy TEXT NOT NULL DEFAULT 'auto',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT,
  conversations_json TEXT,
  compact_summary TEXT,
  compacted_at TEXT,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kanban_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
  task_queue_id TEXT REFERENCES task_queue(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  column_status TEXT NOT NULL DEFAULT 'todo' CHECK (column_status IN ('todo', 'in_progress', 'review', 'done', 'blocked')),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daemon_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('user_habit', 'skill_candidate', 'hot_repo')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  source TEXT NOT NULL,
  reason TEXT,
  discord_channel_id TEXT,
  discord_message_id TEXT,
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lesson_projects (
  lesson_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
  task_queue_id TEXT REFERENCES task_queue(id) ON DELETE SET NULL,
  repo_workdir TEXT NOT NULL,
  worktree_path TEXT NOT NULL UNIQUE,
  branch_name TEXT NOT NULL,
  base_ref TEXT,
  base_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cleaned', 'orphaned', 'failed')),
  is_dirty INTEGER NOT NULL DEFAULT 0,
  ahead_commits INTEGER NOT NULL DEFAULT 0,
  last_diff_stat TEXT,
  harness TEXT,
  pr_number INTEGER,
  external INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  cleaned_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_usage (
  project_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  used_percent_total REAL NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  last_updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, bucket)
);

CREATE TABLE IF NOT EXISTS project_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  task_id TEXT,
  run_id TEXT,
  thread_id TEXT,
  bucket TEXT NOT NULL,
  used_percent_delta REAL NOT NULL DEFAULT 0,
  tier TEXT,
  model TEXT,
  harness TEXT,
  phased_split INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_usage_events_proj_time
  ON project_usage_events(project_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_usage_events_time
  ON project_usage_events(recorded_at DESC);

CREATE TABLE IF NOT EXISTS claude_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  task_id TEXT,
  run_id TEXT,
  thread_id TEXT,
  model TEXT NOT NULL,
  tier TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_claude_usage_events_proj_time
  ON claude_usage_events(project_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_claude_usage_events_thread_time
  ON claude_usage_events(thread_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS fleet_nodes (
  node_id TEXT PRIMARY KEY,
  display_name TEXT,
  platform TEXT,
  tailscale_ip TEXT,
  lan_ip TEXT,
  source TEXT NOT NULL DEFAULT 'agent',
  status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'offline')),
  offline_alerted INTEGER NOT NULL DEFAULT 0,
  last_seen_ms INTEGER NOT NULL,
  last_alert_ms INTEGER,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_recall_entries (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  run_id TEXT,
  project_id TEXT,
  thread_id TEXT,
  prompt TEXT NOT NULL,
  summary TEXT NOT NULL,
  reply_excerpt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS session_recall_fts USING fts5(
  id UNINDEXED,
  prompt,
  summary,
  reply_excerpt,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS review_state (
  subject TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  review TEXT NOT NULL,
  reviewed_tree TEXT,
  updated_at TEXT NOT NULL
);

-- One row per commit and workflow; a rerun replaces the result, not the time it was first seen.
CREATE TABLE IF NOT EXISTS check_results (
  worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('local', 'ci')),
  workflow TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  passed INTEGER NOT NULL,
  model TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (worktree_id, source, workflow, head_sha)
);

CREATE INDEX IF NOT EXISTS idx_handoffs_run_id ON handoffs(run_id, step_index);
CREATE INDEX IF NOT EXISTS idx_hitl_status ON hitl_queue(status, created_at);
CREATE INDEX IF NOT EXISTS idx_event_logs_run_id ON event_logs(run_id, id);
CREATE INDEX IF NOT EXISTS idx_group_cooldowns_until ON group_cooldowns(cooldown_until_ms);
CREATE INDEX IF NOT EXISTS idx_task_queue_status ON task_queue(status, created_at);
CREATE INDEX IF NOT EXISTS idx_projects_channel_id ON projects(discord_channel_id);
CREATE INDEX IF NOT EXISTS idx_threads_project_updated ON threads(project_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_kanban_tasks_board ON kanban_tasks(project_id, column_status, position);
CREATE INDEX IF NOT EXISTS idx_proposals_status_kind ON proposals(status, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_worktrees_status_used ON worktrees(status, last_used_at);
CREATE INDEX IF NOT EXISTS idx_worktrees_thread_status ON worktrees(thread_id, status);
CREATE INDEX IF NOT EXISTS idx_worktrees_project_status ON worktrees(project_id, status);
CREATE INDEX IF NOT EXISTS idx_worktrees_repo_branch ON worktrees(repo_workdir, branch_name, last_used_at DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_nodes_status_seen ON fleet_nodes(status, last_seen_ms);
CREATE INDEX IF NOT EXISTS idx_session_recall_project_created ON session_recall_entries(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_session_recall_task_id ON session_recall_entries(task_id);
`;
