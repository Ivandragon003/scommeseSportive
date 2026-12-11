-- A-prezzo (backend/experiments/a-price/PROTOCOLLO.md): price strategy on Pinnacle without margin.
-- Additive and separate from the A/C research tables; only the A portfolio ledger is shared.
CREATE TABLE IF NOT EXISTS a_price_proposals (
  id TEXT PRIMARY KEY,
  protocol_sha256 TEXT NOT NULL,
  match_id TEXT NOT NULL UNIQUE,
  input_id TEXT NOT NULL,
  market TEXT NOT NULL CHECK(market IN ('1x2','totals')),
  selection TEXT NOT NULL CHECK(selection IN ('homeWin','draw','awayWin','over25','under25')),
  min_odds REAL NOT NULL CHECK(min_odds>=1.30),
  pinnacle_probability REAL NOT NULL CHECK(pinnacle_probability>0 AND pinnacle_probability<1),
  pinnacle_fair_odds REAL NOT NULL CHECK(pinnacle_fair_odds>1),
  best_odds REAL CHECK(best_odds IS NULL OR best_odds>1),
  best_bookmaker TEXT,
  best_origin TEXT,
  reached_by_json TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  kickoff_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS a_price_bets (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE REFERENCES a_price_proposals(id),
  portfolio_id TEXT NOT NULL REFERENCES research_portfolios(id) CHECK(portfolio_id='shadow_A'),
  bookmaker TEXT NOT NULL CHECK(bookmaker='888sport'),
  match_id TEXT NOT NULL,
  selection TEXT NOT NULL,
  odds REAL NOT NULL CHECK(odds>1),
  stake_cents INTEGER NOT NULL CHECK(stake_cents>0),
  base_equity_cents INTEGER NOT NULL CHECK(base_equity_cents>0),
  placed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS a_price_settlements (
  bet_id TEXT PRIMARY KEY REFERENCES a_price_bets(id),
  multiplier REAL NOT NULL CHECK(multiplier>=0),
  return_cents INTEGER NOT NULL CHECK(return_cents>=0),
  evidence_json TEXT NOT NULL,
  settled_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS a_price_manual_bets (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES a_price_proposals(id),
  match_id TEXT NOT NULL,
  selection TEXT NOT NULL,
  it_bookmaker TEXT NOT NULL,
  odds_taken REAL NOT NULL CHECK(odds_taken>1),
  stake_cents INTEGER NOT NULL CHECK(stake_cents>0),
  placed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS a_price_manual_bets_proposal ON a_price_manual_bets(proposal_id);
CREATE TABLE IF NOT EXISTS a_price_closings (
  proposal_id TEXT PRIMARY KEY REFERENCES a_price_proposals(id),
  source TEXT NOT NULL CHECK(source IN ('pinnacle','average')),
  probability REAL NOT NULL CHECK(probability>0 AND probability<1),
  evidence_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS a_price_pinnacle_closings (
  proposal_id TEXT PRIMARY KEY REFERENCES a_price_proposals(id),
  probability REAL NOT NULL CHECK(probability>0 AND probability<1),
  captured_at TEXT NOT NULL,
  kickoff_at TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  CHECK(julianday(captured_at)<julianday(kickoff_at))
);
CREATE TRIGGER IF NOT EXISTS a_price_proposals_immutable_update BEFORE UPDATE ON a_price_proposals BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_proposals_immutable_delete BEFORE DELETE ON a_price_proposals BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_bets_immutable_update BEFORE UPDATE ON a_price_bets BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_bets_immutable_delete BEFORE DELETE ON a_price_bets BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_settlements_immutable_update BEFORE UPDATE ON a_price_settlements BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_settlements_immutable_delete BEFORE DELETE ON a_price_settlements BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_manual_bets_immutable_update BEFORE UPDATE ON a_price_manual_bets BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_manual_bets_immutable_delete BEFORE DELETE ON a_price_manual_bets BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_closings_immutable_update BEFORE UPDATE ON a_price_closings BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_closings_immutable_delete BEFORE DELETE ON a_price_closings BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_pinnacle_closings_immutable_update BEFORE UPDATE ON a_price_pinnacle_closings BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS a_price_pinnacle_closings_immutable_delete BEFORE DELETE ON a_price_pinnacle_closings BEGIN SELECT RAISE(ABORT,'a-price evidence is immutable'); END;
