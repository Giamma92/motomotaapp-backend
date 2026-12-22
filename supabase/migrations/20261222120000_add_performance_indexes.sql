-- High-frequency composite indexes for MotoMota backend queries
CREATE INDEX IF NOT EXISTS idx_notifications_user_read_created
  ON notifications (user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_read_at
  ON notifications (is_read, read_at);

CREATE INDEX IF NOT EXISTS idx_standings_entries_champ_cal_user
  ON standings_entries (championship_id, calendar_id, user_id);

CREATE INDEX IF NOT EXISTS idx_lineups_champ_user_cal
  ON lineups (championship_id, user_id, calendar_id);

CREATE INDEX IF NOT EXISTS idx_race_bets_champ_cal_user
  ON race_bets (championship_id, calendar_id, user_id);

CREATE INDEX IF NOT EXISTS idx_sprint_bets_champ_cal_user
  ON sprint_bets (championship_id, calendar_id, user_id);

CREATE INDEX IF NOT EXISTS idx_push_subs_user_endpoint
  ON user_push_subscriptions (user_id, endpoint);
