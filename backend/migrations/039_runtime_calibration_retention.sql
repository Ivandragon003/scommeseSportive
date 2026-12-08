CREATE TABLE IF NOT EXISTS runtime_calibration_retention (
  role TEXT PRIMARY KEY CHECK(role IN ('incumbent','candidate')),
  active_keys TEXT NOT NULL DEFAULT '[]',
  pending_keys TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO runtime_calibration_retention(role) VALUES ('incumbent'), ('candidate');

CREATE VIEW IF NOT EXISTS runtime_calibration_pinned_keys AS
  SELECT k.value AS cache_key FROM runtime_calibration_retention r, json_each(r.active_keys) k
  UNION
  SELECT k.value AS cache_key FROM runtime_calibration_retention r, json_each(r.pending_keys) k;

-- An older writer can still execute the original global DELETE after insertion.
CREATE TRIGGER IF NOT EXISTS runtime_calibration_pin_no_delete
BEFORE DELETE ON runtime_calibration_profiles
WHEN OLD.cache_key IN (SELECT cache_key FROM runtime_calibration_pinned_keys)
BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER IF NOT EXISTS runtime_calibration_pin_no_replace
BEFORE UPDATE ON runtime_calibration_profiles
WHEN OLD.cache_key IN (SELECT cache_key FROM runtime_calibration_pinned_keys)
BEGIN
  SELECT CASE WHEN NEW.cache_key IS NOT OLD.cache_key OR NEW.competition IS NOT OLD.competition
    OR NEW.payload_json IS NOT OLD.payload_json OR NEW.payload_sha256 IS NOT OLD.payload_sha256
    THEN RAISE(ABORT,'protected calibration profile differs') END;
  SELECT RAISE(IGNORE);
END;

-- Make space in the same statement as the insert. Only existing pinned rows count.
CREATE TRIGGER IF NOT EXISTS runtime_calibration_pin_trim
AFTER INSERT ON runtime_calibration_profiles
BEGIN
  DELETE FROM runtime_calibration_profiles WHERE cache_key IN (
    SELECT p.cache_key FROM runtime_calibration_profiles p
    ORDER BY (p.cache_key IN (SELECT cache_key FROM runtime_calibration_pinned_keys)) DESC,
      p.created_at DESC, p.cache_key DESC LIMIT -1 OFFSET 128
  );
END;
