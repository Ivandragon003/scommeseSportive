"""Price edge without a model: is a soft bookmaker's opening price above Pinnacle's fair probability?

Decision information: opening prices only (Pinnacle opening without margin = fair probability).
Reference: Pinnacle closing without margin (CLV). Closing prices are never used as executable prices.
Input: artifacts/price-edge/rows.jsonl (extract.cjs). Output: aggregate JSON only.
"""
import argparse
import json
from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
THRESHOLDS = (0.0, 0.01, 0.02, 0.03, 0.05)
SOFT_1X2 = ('B365', 'BW', 'WH', 'IW', 'VC', '1XB', 'BV', 'BMGM', 'CL', 'LB', 'BFD')
REPS = 2000


METHOD = 'proportional'


def fair(prices):
    """Pinnacle probability without margin: proportional, power or Shin (METHOD)."""
    if prices is None or any(p is None for p in prices):
        return None
    q = 1 / np.asarray(prices, float)
    if METHOD == 'power':
        lo, hi = .5, 3.
        for _ in range(60):
            k = (lo + hi) / 2
            lo, hi = (k, hi) if (q ** k).sum() > 1 else (lo, k)
        return q ** k / (q ** k).sum()
    if METHOD == 'shin':
        s = q.sum()
        def probs(z):
            return (np.sqrt(z ** 2 + 4 * (1 - z) * q ** 2 / s) - z) / (2 * (1 - z))
        lo, hi = 0., .4
        for _ in range(60):
            z = (lo + hi) / 2
            lo, hi = (z, hi) if probs(z).sum() > 1 else (lo, z)
        p = probs(z)
        return p / p.sum()
    return q / q.sum()


def won(market, i, h, a):
    if market == '1X2':
        return (h > a, h == a, h < a)[i]
    return (h + a > 2.5, h + a < 2.5)[i]


def candidates(rows):
    """One row per (match, market, outcome, bookmaker) with an opening price and both Pinnacle sheets."""
    out = []
    for r in rows:
        week = date.fromisoformat(r['date']).isocalendar()
        block = f"{r['league']}|{week[0]}-{week[1]:02d}"
        for market, sheet, pin, books in (('1X2', r['x12'], 'PS', SOFT_1X2 + ('Max',)), ('O/U 2,5', r['ou25'], 'P', ('B365', 'Max'))):
            fo, fc = fair(sheet[pin]['open']), fair(sheet[pin]['close'])
            if fo is None or fc is None:
                continue
            avail = [b for b in sheet if b not in ('Avg', 'Max', pin) and all(sheet[b]['open'] or [None])]
            implied = {b: 1 / np.asarray(sheet[b]['open'], float) for b in avail if all(sheet[b]['open'])}
            for b in books:
                if b not in sheet or not all(sheet[b]['open'] or [None]):
                    continue
                for i, odds in enumerate(sheet[b]['open']):
                    others = [implied[k][i] for k in implied if k != b]
                    out.append({'league': r['league'], 'season': r['season'], 'block': block, 'market': market,
                                'book': b, 'odds': odds, 'edge': odds * fo[i] - 1, 'clv': odds * fc[i] - 1,
                                'roi': (odds - 1) if won(market, i, r['homeGoals'], r['awayGoals']) else -1.0,
                                'dev': (1 / odds - np.mean(others)) if others else 0.0})
    return out


def boot(values, blocks, seed=20261209):
    values, blocks = np.asarray(values, float), np.asarray(blocks)
    _, ids = np.unique(blocks, return_inverse=True)
    n = ids.max() + 1
    sums, counts = np.bincount(ids, weights=values, minlength=n), np.bincount(ids, minlength=n)
    draws = np.random.default_rng(seed).integers(n, size=(REPS, n))
    stats = sums[draws].sum(axis=1) / np.maximum(counts[draws].sum(axis=1), 1)
    lo, hi = np.quantile(stats, [.025, .975])
    return [float(lo), float(hi)]


def summarize(items):
    if len(items) < 20:
        return {'bets': len(items), 'note': 'meno di 20 giocate'}
    clv = np.array([x['clv'] for x in items])
    roi = np.array([x['roi'] for x in items])
    blocks = [x['block'] for x in items]
    order = np.sort(clv)[::-1]
    clv_ci, roi_ci = boot(clv, blocks), boot(roi, blocks)
    return {'bets': len(items), 'meanEdge': float(np.mean([x['edge'] for x in items])), 'meanOdds': float(np.mean([x['odds'] for x in items])),
            'clv': float(clv.mean()), 'clvCi95': clv_ci, 'clvVerdict': 'positivo' if clv_ci[0] > 0 else 'negativo' if clv_ci[1] < 0 else 'non dimostrato',
            'shareClvPositive': float((clv > 0).mean()), 'roi': float(roi.mean()), 'roiCi95': roi_ci,
            'roiVerdict': 'positivo' if roi_ci[0] > 0 else 'negativo' if roi_ci[1] < 0 else 'non dimostrato',
            'top10ShareOfClv': float(order[:10].sum() / clv.sum()) if clv.sum() > 0 else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, default=ROOT / 'artifacts/price-edge/rows.jsonl')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/price-edge/results.json')
    parser.add_argument('--method', choices=('proportional', 'power', 'shin'), default='proportional')
    args = parser.parse_args()
    global METHOD
    METHOD = args.method
    rows = [json.loads(line) for line in args.rows.read_text(encoding='utf-8').splitlines() if line]
    cand = candidates(rows)
    # Anomalous quotes: implied probability more than 3 standard deviations from the other bookmakers.
    sd = {}
    for key in {(c['market'], c['book']) for c in cand}:
        devs = np.array([c['dev'] for c in cand if (c['market'], c['book']) == key])
        sd[key] = float(devs.std()) or 1.0
    clean = [c for c in cand if abs(c['dev']) <= 3 * sd[(c['market'], c['book'])] and 1.01 < c['odds'] < 50]
    groups = {'Bet365': lambda c: c['book'] == 'B365', 'Bwin (solo 1X2)': lambda c: c['book'] == 'BW',
              'Altri soft (solo 1X2)': lambda c: c['book'] in SOFT_1X2 and c['book'] not in ('B365', 'BW'),
              'Migliore quota (Max, non giocabile)': lambda c: c['book'] == 'Max'}
    result = {'scope': {'marginMethod': METHOD, 'matches': len(rows), 'candidatePrices': len(cand), 'afterAnomalyFilter': len(clean),
                        'excludedAnomalous': len(cand) - len(clean),
                        'seasons': sorted({r['season'] for r in rows}), 'leagues': sorted({r['league'] for r in rows})},
              'byThreshold': {}, 'detail': {}}
    for name, pick in groups.items():
        for m in THRESHOLDS:
            bets = [c for c in clean if pick(c) and c['edge'] >= m]
            result['byThreshold'][f'{name}|{m:.2f}'] = {**summarize(bets), 'unfiltered': summarize(
                [c for c in cand if pick(c) and c['edge'] >= m])['clv'] if len([c for c in cand if pick(c) and c['edge'] >= m]) >= 20 else None}
    for name in ('Bet365', 'Bwin (solo 1X2)'):
        pick = groups[name]
        for m in (0.02, 0.03):
            bets = [c for c in clean if pick(c) and c['edge'] >= m]
            detail = defaultdict(dict)
            for key in ('league', 'season', 'market'):
                for value in sorted({b[key] for b in bets}):
                    detail[key][value] = summarize([b for b in bets if b[key] == value])
            detail['leaveOneLeagueOut'] = {lg: summarize([b for b in bets if b['league'] != lg]).get('clv')
                                           for lg in sorted({b['league'] for b in bets})}
            detail['oddsBand'] = {band: summarize([b for b in bets if lo <= b['odds'] < hi])
                                  for band, (lo, hi) in {'<2': (1, 2), '2-3': (2, 3), '3-5': (3, 5), '>=5': (5, 99)}.items()}
            result['detail'][f'{name}|{m:.2f}'] = detail
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps(result['scope'], ensure_ascii=False))


if __name__ == '__main__':
    main()
