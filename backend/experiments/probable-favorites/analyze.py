"""Probable outcomes at an acceptable price, market only (no model): read-only check before the A patch.

Selection: every 1X2 and Over/Under 2.5 outcome whose Pinnacle opening probability without margin (Shin)
is at least 70%, with the offered opening price at least 1.30. Variant "fair": offered price also at least
the Pinnacle fair price (1 / fair probability). Rule "one per match": among the qualifying outcomes of a
match only the one with the highest fair probability is kept.
Prices: Bet365 opening, best opening (Max, not playable on one site) and Pinnacle opening.
Reference: Pinnacle closing without margin (CLV). Input: artifacts/price-edge/rows.jsonl (price-edge/extract.cjs).
Output: aggregate JSON only.
"""
import argparse
import json
import sys
from datetime import date
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'price-edge'))
import analyze as pe  # noqa: E402  (same Shin removal and block bootstrap as the price-edge study)

pe.METHOD = 'shin'
MIN_PROB, MIN_ODDS = 0.70, 1.30
SOURCES = {'Bet365': {'1X2': 'B365', 'O/U 2,5': 'B365'}, 'Migliore quota (Max)': {'1X2': 'Max', 'O/U 2,5': 'Max'},
           'Pinnacle': {'1X2': 'PS', 'O/U 2,5': 'P'}}
PIN = {'1X2': 'PS', 'O/U 2,5': 'P'}


def outcomes(rows):
    """Qualifying outcomes by fair probability only; prices are attached per source."""
    out = []
    for r in rows:
        week = date.fromisoformat(r['date']).isocalendar()
        block = f"{r['league']}|{week[0]}-{week[1]:02d}"
        for market, sheet in (('1X2', r['x12']), ('O/U 2,5', r['ou25'])):
            pin = sheet.get(PIN[market])
            fo, fc = (pe.fair(pin['open']), pe.fair(pin['close'])) if pin else (None, None)
            if fo is None or fc is None:
                continue
            for i, p in enumerate(fo):
                if p < MIN_PROB:
                    continue
                prices = {}
                for name, books in SOURCES.items():
                    book = sheet.get(books[market])
                    odds = book['open'][i] if book and book['open'] else None
                    if odds is not None and 1.01 < odds < 50:
                        prices[name] = odds
                out.append({'match': f"{r['date']}|{r['home']}|{r['away']}", 'league': r['league'], 'season': r['season'],
                            'block': block, 'market': market, 'p': float(p), 'pClose': float(fc[i]), 'prices': prices,
                            'won': bool(pe.won(market, i, r['homeGoals'], r['awayGoals']))})
    return out


def bets(cands, source, fair_only, one_per_match):
    chosen = []
    for c in cands:
        odds = c['prices'].get(source)
        if odds is None or odds < MIN_ODDS or (fair_only and odds < 1 / c['p']):
            continue
        chosen.append({**c, 'odds': odds, 'edge': odds * c['p'] - 1, 'clv': odds * c['pClose'] - 1,
                       'roi': odds - 1 if c['won'] else -1.0})
    if one_per_match:
        best = {}
        for b in chosen:
            if b['match'] not in best or b['p'] > best[b['match']]['p']:
                best[b['match']] = b
        chosen = list(best.values())
    return chosen


def summary(items):
    s = pe.summarize(items)
    if len(items) >= 20:
        s['winRate'] = float(np.mean([b['won'] for b in items]))
        s['meanFairProb'] = float(np.mean([b['p'] for b in items]))
        s.pop('top10ShareOfClv', None)
    return s


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, default=ROOT / 'artifacts/price-edge/rows.jsonl')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/probable-favorites/results.json')
    args = parser.parse_args()
    rows = [json.loads(line) for line in args.rows.read_text(encoding='utf-8').splitlines() if line]
    cands = outcomes(rows)
    result = {'scope': {'marginMethod': 'shin', 'minFairProbability': MIN_PROB, 'minOdds': MIN_ODDS, 'matches': len(rows),
                        'qualifyingOutcomes': len(cands), 'seasons': sorted({r['season'] for r in rows}),
                        'leagues': sorted({r['league'] for r in rows})}, 'results': {}}
    for variant, fair_only in (('base', False), ('quota>=giusta', True)):
        for source in SOURCES:
            for per_match in (True, False):
                items = bets(cands, source, fair_only, per_match)
                key = f"{variant}|{source}|{'una per partita' if per_match else 'tutti gli esiti'}"
                entry = {'total': summary(items)}
                if per_match:
                    for field in ('league', 'season', 'market'):
                        entry[field] = {v: summary([b for b in items if b[field] == v]) for v in sorted({b[field] for b in items})}
                result['results'][key] = entry
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps(result['scope'], ensure_ascii=False))


if __name__ == '__main__':
    main()
