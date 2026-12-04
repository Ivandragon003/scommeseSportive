-- One alert per recipient, provider account and quota accounting month; no address or key is stored.
CREATE TABLE IF NOT EXISTS odds_quota_email_outbox (
  provider TEXT NOT NULL, account_scope TEXT NOT NULL, month TEXT NOT NULL,
  recipient_key TEXT NOT NULL, payload_hash TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT,
  PRIMARY KEY(provider, account_scope, month, recipient_key)
);
