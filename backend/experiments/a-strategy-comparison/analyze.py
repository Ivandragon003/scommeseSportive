"""Three Model A selection strategies on the chronological replay, as frozen in PROTOCOLLO.md.

Inputs (git-ignored, read only): artifacts/market-benchmark/dataset.jsonl (replay + football-data prices) and
artifacts/price-edge/rows.jsonl (Max columns). Output: aggregate JSON with the SHA-256 of the protocol.
"""
import argparse
import hashlib
import json
import sys
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'market-benchmark'))
import analyze as mb  # noqa: E402  (same calibration recipe and no-vig methods as the benchmark)

KEYS = ['homeWin', 'draw', 'awayWin', 'over25', 'under25']
CAL_INDEX = [0, 1, 2, 7, 8]                     # columns of the 15 calibrated outcomes
EV_THRESHOLD = {'homeWin': .030, 'draw': .030, 'awayWin': .030, 'over25': .028, 'under25': .045}
Q_OLD = 0.45
REPS, SEED = 2000, 20261211


def old_weight(key):
    adj = -0.04 if key == 'under25' else 0.04
    return float(np.clip(0.50 + 0.35 * Q_OLD + adj, 0.40, 0.84))


def max_prices(dataset_rows, pe_rows):
    """Max opening/closing per match, joined by date ±1 day and identical average opening/closing 1X2."""
    index = defaultdict(list)
    for r in pe_rows:
        index[r['date']].append(r)
    out = {}
    for r in dataset_rows:
        day = date.fromisoformat(r['kickoffAt'][:10])
        ao, ac = r['prices']['avgOpen'], r['prices']['avgClose']
        hits = [c for d in (-1, 0, 1) for c in index[(day + timedelta(days=d)).isoformat()]
                if c['x12']['Avg']['open'] == [ao['homeWin'], ao['draw'], ao['awayWin']]
                and c['x12']['Avg']['close'] == [ac['homeWin'], ac['draw'], ac['awayWin']]]
        if len(hits) == 1:
            m = hits[0]
            out[r['matchId']] = dict(zip(KEYS, m['x12']['Max']['open'] + m['ou25']['Max']['open']))
    return out


def complete(prices):
    return prices is not None and all(prices.get(k) for k in KEYS)


def won(key, h, a):
    return {'homeWin': h > a, 'draw': h == a, 'awayWin': h < a, 'over25': h + a > 2.5, 'under25': h + a < 2.5}[key]


def no_vig5(prices, method):
    one = mb.no_vig([prices[k] for k in KEYS[:3]], method)
    ou = mb.no_vig([prices['over25'], prices['under25']], method)
    return dict(zip(KEYS, list(one) + list(ou)))


def select(match, source, strategy):
    """Returns (key, odds, decision probability) or None, following the protocol."""
    price = match[source]
    model = match['model']
    if strategy in ('1', '2'):
        market = no_vig5(price, 'proportional')
        best = None
        for k in KEYS:
            w = old_weight(k) if strategy == '1' else 0.05
            p = w * model[k] + (1 - w) * market[k]
            odds = price[k]
            ev = p * odds - 1
            if 1.40 <= odds <= 8.00 and ev >= EV_THRESHOLD[k] and (best is None or ev > best[3]):
                best = (k, odds, p, ev)
        return best[:3] if best else None
    eligible = [k for k in KEYS if price[k] >= 1.30]
    if not eligible:
        return None
    k = max(eligible, key=lambda x: model[x])
    odds, p = price[k], model[k]
    if strategy == '3a' and odds < 0.93 / p:
        return None
    if strategy == '3b' and odds < 1 / match['pinOpen'][k]:
        return None
    return k, odds, p


def boot(values, blocks):
    values, blocks = np.asarray(values, float), np.asarray(blocks)
    _, ids = np.unique(blocks, return_inverse=True)
    n = ids.max() + 1
    sums, counts = np.bincount(ids, weights=values, minlength=n), np.bincount(ids, minlength=n)
    draws = np.random.default_rng(SEED).integers(n, size=(REPS, n))
    stats = sums[draws].sum(axis=1) / np.maximum(counts[draws].sum(axis=1), 1)
    return [float(x) for x in np.quantile(stats, [.025, .975])]


def verdict(ci):
    return 'positivo' if ci[0] > 0 else 'negativo' if ci[1] < 0 else 'non dimostrato'


def summarize(bets):
    if len(bets) < 20:
        return {'bets': len(bets), 'note': 'meno di 20 giocate'}
    bets = sorted(bets, key=lambda b: (b['kickoffAt'], b['matchId']))
    roi = np.array([b['profit'] for b in bets])
    clv = np.array([b['clv'] for b in bets])
    blocks = [b['block'] for b in bets]
    curve = np.concatenate([[0.], np.cumsum(roi)])
    drawdown = float((np.maximum.accumulate(curve) - curve).max())
    roi_ci, clv_ci = boot(roi, blocks), boot(clv, blocks)
    return {'bets': len(bets), 'meanOdds': float(np.mean([b['odds'] for b in bets])),
            'winRate': float(np.mean([b['won'] for b in bets])),
            'expectedWinRateStrategy': float(np.mean([b['p'] for b in bets])),
            'expectedWinRatePinnacleClose': float(np.mean([b['pClose'] for b in bets])),
            'roi': float(roi.mean()), 'roiCi95': roi_ci, 'roiVerdict': verdict(roi_ci),
            'clv': float(clv.mean()), 'clvCi95': clv_ci, 'clvVerdict': verdict(clv_ci),
            'profitUnits': float(roi.sum()), 'maxDrawdownUnits': drawdown,
            'byOutcome': {k: sum(1 for b in bets if b['key'] == k) for k in KEYS}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dataset', type=Path, default=ROOT / 'artifacts/market-benchmark/dataset.jsonl')
    parser.add_argument('--price-edge-rows', type=Path, default=ROOT / 'artifacts/price-edge/rows.jsonl')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/a-strategy-comparison/results.json')
    args = parser.parse_args()
    protocol_sha = hashlib.sha256((HERE / 'PROTOCOLLO.md').read_bytes()).hexdigest()

    all_rows = [json.loads(line) for line in args.dataset.read_text(encoding='utf-8').splitlines() if line]
    with_model = [r for r in all_rows if r['model'] is not None]
    _, cal, recipe = mb.calibrated_model(with_model)
    pe_rows = [json.loads(line) for line in args.price_edge_rows.read_text(encoding='utf-8').splitlines() if line]
    maxp = max_prices(with_model, pe_rows)

    matches, excluded = [], defaultdict(int)
    for i, r in enumerate(with_model):
        if r['season'] not in mb.EVAL_SEASONS:
            continue
        p = r['prices']
        need = {'b365Open': p['b365Open'], 'pinOpen': p['pinOpen'], 'pinClose': p['pinClose']}
        missing = [name for name, sheet in need.items() if not complete(sheet)]
        if missing:
            excluded['foglio incompleto: ' + ', '.join(missing)] += 1
            continue
        if not complete(maxp.get(r['matchId'])):
            excluded['migliore quota non collegata o incompleta'] += 1
            continue
        week = date.fromisoformat(r['kickoffAt'][:10]).isocalendar()
        matches.append({'matchId': r['matchId'], 'league': r['competition'], 'season': r['season'],
                        'kickoffAt': r['kickoffAt'], 'block': f"{r['competition']}|{week[0]}-{week[1]:02d}",
                        'h': r['homeGoals'], 'a': r['awayGoals'],
                        'model': dict(zip(KEYS, cal[i, CAL_INDEX])), 'b365': p['b365Open'], 'max': maxp[r['matchId']],
                        'pinOpen': no_vig5(p['pinOpen'], 'shin'), 'pinClose': no_vig5(p['pinClose'], 'shin')})

    result = {'protocolSha256': protocol_sha, 'calibration': recipe,
              'scope': {'evaluatedMatches': len(matches), 'excluded': dict(excluded),
                        'seasons': sorted({m['season'] for m in matches}), 'leagues': sorted({m['league'] for m in matches})},
              'results': {}}
    names = {'1': 'A precedente', '2': 'A attuale', '3a': 'A proposta 3a (≤7% sotto la quota giusta del modello)',
             '3b': 'A proposta 3b (non sotto la quota giusta di Pinnacle)'}
    for strategy, name in names.items():
        for source, label in (('b365', 'Bet365'), ('max', 'Migliore quota (Max)')):
            bets = []
            for m in matches:
                pick = select(m, source, strategy)
                if pick is None:
                    continue
                k, odds, p = pick
                ok = won(k, m['h'], m['a'])
                bets.append({'matchId': m['matchId'], 'kickoffAt': m['kickoffAt'], 'block': m['block'], 'league': m['league'],
                             'season': m['season'], 'key': k, 'odds': odds, 'p': p, 'pClose': m['pinClose'][k],
                             'won': ok, 'profit': odds - 1 if ok else -1.0, 'clv': odds * m['pinClose'][k] - 1})
            entry = {'total': summarize(bets)}
            for field in ('league', 'season'):
                entry[field] = {v: summarize([b for b in bets if b[field] == v]) for v in sorted({b[field] for b in bets})}
            result['results'][f'{name}|{label}'] = entry
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'protocolSha256': protocol_sha, **result['scope']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
