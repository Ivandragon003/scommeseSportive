-- Diagnostic first local observation of a newly imported shot count. Existing observations are never backfilled.
CREATE TABLE IF NOT EXISTS model_a_shot_field_observations (
  match_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK(field IN ('home_shots','away_shots','home_shots_on_target','away_shots_on_target')),
  value INTEGER NOT NULL CHECK(typeof(value)='integer' AND value>=0),
  kickoff_at TEXT NOT NULL,
  source_sha256 TEXT NOT NULL REFERENCES final_observation_sources(sha256),
  code TEXT NOT NULL CHECK(code IN ('I1','E0','SP1','D1','F1')),
  season_start INTEGER NOT NULL,
  attempt_id INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  first_observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  provider_published_at TEXT CHECK(provider_published_at IS NULL),
  PRIMARY KEY(match_id,field),
  CHECK(COALESCE(julianday(kickoff_at)<julianday(acquired_at)
    AND julianday(requested_at)<=julianday(acquired_at) AND julianday(acquired_at)<=julianday(finished_at)
    AND julianday(requested_at)<julianday(finished_at) AND julianday(finished_at)<=julianday(first_observed_at),0))
);
CREATE TRIGGER IF NOT EXISTS model_a_shot_field_observations_check_insert BEFORE INSERT ON model_a_shot_field_observations BEGIN
  SELECT RAISE(ABORT, 'model_a_shot_field_observation_time_invalid')
    WHERE NEW.first_observed_at IS NOT strftime('%Y-%m-%dT%H:%M:%fZ','now');
  SELECT RAISE(IGNORE) WHERE EXISTS(SELECT 1 FROM model_a_shot_field_observations
    WHERE match_id=NEW.match_id AND field=NEW.field);
END;
CREATE TRIGGER IF NOT EXISTS model_a_shot_field_observations_no_update BEFORE UPDATE ON model_a_shot_field_observations BEGIN
  SELECT RAISE(ABORT, 'model_a_shot_field_observation_immutable');
END;
CREATE TRIGGER IF NOT EXISTS model_a_shot_field_observations_no_delete BEFORE DELETE ON model_a_shot_field_observations BEGIN
  SELECT RAISE(ABORT, 'model_a_shot_field_observation_immutable');
END;
