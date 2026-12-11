"""PROTOCOLLO-PUNTATA-DINAMICA.md: the bets of analyze.py, sized with the previous A engine's Kelly and risk rules.

Same inputs and match set as analyze.py. Output: aggregate JSON with the SHA-256 of both protocols.
"""
import hashlib
import importlib.util
import json
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('strategy_base', HERE / 'analyze.py')
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)
mb, KEYS, ROOT = base.mb, base.KEYS, base.ROOT

U, C = 0.697, 0.228
START_CENTS = 100_000
FIXED_CENTS = 1_000
MULT = {'HIGH': 1.20, 'MEDIUM': 1.00, 'LOW': 0.70}
ROME = ZoneInfo('Europe/Rome')


def stake_percent(p, odds, key):
    """Previous engine: quarter Kelly capped at 4%, confidence multiplier, uncertainty discount, risk penalty."""
    ev = p * odds - 1
    b = odds - 1
    full = (b * p - (1 - p)) / b
    kelly = min(0.25 * full, 0.04) * 100 if full > 0 else 0.0
    confidence = 'HIGH' if ev >= 0.08 and kelly >= 1.5 else 'MEDIUM' if ev >= 0.05 and kelly >= 0.8 else 'LOW'
    base_pct = max(0.25, min(4.0, kelly * MULT[confidence]) * (1 - U * 0.55))
    risk = U * 0.35 + (0.10 if odds >= 5 else 0) + (0.22 if odds > 8 else 0) + (0.05 if key == 'under25' else 0) - max(0, C - 0.7) * 0.12
    risk = min(0.65, max(0.0, round(risk, 3)))
    pct = round(max(0.25, min(4.0, kelly, base_pct * (1 - 0.7 * risk))), 2)
    return pct, confidence, ev


def simulate(bets, dynamic):
    by_day = defaultdict(list)
    for b in bets:
        by_day[datetime.fromisoformat(b['kickoffAt'].replace('Z', '+00:00')).astimezone(ROME).date().isoformat()].append(b)
    equity, peak, max_dd, max_dd_pct = START_CENTS, START_CENTS, 0, 0.0
    staked = placed = skipped = 0
    season_start = {}
    rank = {'HIGH': 0, 'MEDIUM': 1, 'LOW': 2}
    for day in sorted(by_day):
        available, pnl = equity, 0
        for b in sorted(by_day[day], key=lambda x: (rank[x['confidence']], -x['ev'], x['matchId'])):
            season_start.setdefault(b['season'], equity)
            stake = int(equity * b['pct'] / 100) if dynamic else FIXED_CENTS
            if stake <= 0 or (dynamic and stake > available):
                skipped += 1
                continue
            available -= stake
            staked += stake
            placed += 1
            pnl += round(stake * b['odds']) - stake if b['won'] else -stake
        equity += pnl
        peak = max(peak, equity)
        if peak - equity > max_dd:
            max_dd = peak - equity
        max_dd_pct = max(max_dd_pct, (peak - equity) / peak if peak else 0)
    seasons = {}
    ordered = sorted(season_start)
    for i, s in enumerate(ordered):
        end = season_start[ordered[i + 1]] if i + 1 < len(ordered) else equity
        seasons[s] = {'startEuro': season_start[s] / 100, 'endEuro': end / 100,
                      'changePercent': 100 * (end - season_start[s]) / season_start[s]}
    profit = equity - START_CENTS
    return {'placed': placed, 'skippedForBalance': skipped, 'finalEuro': equity / 100, 'changePercent': 100 * profit / START_CENTS,
            'maxDrawdownEuro': max_dd / 100, 'maxDrawdownPercent': 100 * max_dd_pct, 'stakedEuro': staked / 100,
            'profitEuro': profit / 100, 'returnOnStakedPercent': 100 * profit / staked if staked else None, 'bySeason': seasons}


def main():
    sha = {n: hashlib.sha256((HERE / n).read_bytes()).hexdigest() for n in ('PROTOCOLLO.md', 'PROTOCOLLO-PUNTATA-DINAMICA.md')}
    all_rows = [json.loads(l) for l in (ROOT / 'artifacts/market-benchmark/dataset.jsonl').read_text(encoding='utf-8').splitlines() if l]
    with_model = [r for r in all_rows if r['model'] is not None]
    _, cal, _ = mb.calibrated_model(with_model)
    pe_rows = [json.loads(l) for l in (ROOT / 'artifacts/price-edge/rows.jsonl').read_text(encoding='utf-8').splitlines() if l]
    maxp = base.max_prices(with_model, pe_rows)
    matches = []
    for i, r in enumerate(with_model):
        if r['season'] not in mb.EVAL_SEASONS:
            continue
        p = r['prices']
        if not all(base.complete(p[s]) for s in ('b365Open', 'pinOpen', 'pinClose')) or not base.complete(maxp.get(r['matchId'])):
            continue
        matches.append({'matchId': r['matchId'], 'season': r['season'], 'kickoffAt': r['kickoffAt'], 'h': r['homeGoals'], 'a': r['awayGoals'],
                        'model': dict(zip(KEYS, cal[i, base.CAL_INDEX])), 'b365': p['b365Open'], 'max': maxp[r['matchId']],
                        'pinOpen': base.no_vig5(p['pinOpen'], 'shin')})
    names = {'1': 'A precedente', '2': 'A attuale', '3a': 'A proposta 3a', '3b': 'A proposta 3b'}
    out = {'protocolSha256': sha, 'matches': len(matches), 'results': {}}
    for strategy, name in names.items():
        for source, label in (('b365', 'Bet365'), ('max', 'Migliore quota (Max)')):
            bets = []
            for m in matches:
                pick = base.select(m, source, strategy)
                if pick is None:
                    continue
                k, odds, prob = pick
                pct, confidence, ev = stake_percent(prob, odds, k)
                bets.append({'matchId': m['matchId'], 'season': m['season'], 'kickoffAt': m['kickoffAt'], 'odds': odds,
                             'won': base.won(k, m['h'], m['a']), 'pct': pct, 'confidence': confidence, 'ev': ev})
            pcts = sorted(b['pct'] for b in bets)
            out['results'][f'{name}|{label}'] = {
                'bets': len(bets), 'stakePercentMedian': pcts[len(pcts) // 2] if pcts else None,
                'confidence': {c: sum(1 for b in bets if b['confidence'] == c) for c in MULT},
                'dynamic': simulate(bets, True), 'fixed10': simulate(bets, False)}
    target = ROOT / 'artifacts/a-strategy-comparison/results-dynamic-stake.json'
    target.write_text(json.dumps(out, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'protocolSha256': sha, 'matches': len(matches)}))


if __name__ == '__main__':
    main()
