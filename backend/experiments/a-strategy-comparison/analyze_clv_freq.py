"""PROTOCOLLO-CLV-FREQUENZA.md: CLV of the registered bets (analysis 1) and frequency-loss curve (analysis 2).

Inputs (git-ignored): artifacts/a-strategy-comparison/real-bets.jsonl (extract_real_bets.cjs) and the inputs of
analyze.py. Output: aggregate JSON with the SHA-256 of the protocol.
"""
import hashlib
import importlib.util
import json
from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('strategy_italia', HERE / 'analyze_italia.py')
it = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(it)
base, mb, KEYS, ROOT = it.base, it.mb, it.KEYS, it.ROOT
TOLERANCES = (0.0, -0.01, -0.02, -0.03, -0.05)


# ---------------------------------------------------------------- analysis 1
def closing_probability(selection, closing):
    """Shin closing probability for the selection, or None when the protocol gives no reference."""
    for source in ('pin', 'avg'):
        c = closing[source]
        one = mb.no_vig([c['homeWin'], c['draw'], c['awayWin']], 'shin') if all(c[k] for k in KEYS[:3]) else None
        ou = mb.no_vig([c['over25'], c['under25']], 'shin') if c['over25'] and c['under25'] else None
        p = None
        if selection in ('homeWin', 'draw', 'awayWin') and one is not None:
            p = one[KEYS.index(selection)]
        elif selection in ('over25', 'under25') and ou is not None:
            p = ou[0 if selection == 'over25' else 1]
        elif selection in ('dnb_home', 'dnb_away') and one is not None:
            p = (one[0] if selection == 'dnb_home' else one[2]) / (one[0] + one[2])
        elif selection in ('double_chance_1x', 'double_chance_x2', 'double_chance_12') and one is not None:
            p = {'double_chance_1x': one[0] + one[1], 'double_chance_x2': one[1] + one[2], 'double_chance_12': one[0] + one[2]}[selection]
        elif selection not in KEYS and not selection.startswith(('dnb_', 'double_chance_')):
            return None, None                     # market without a closing reference in the protocol
        if p is not None:
            return float(p), source
    return None, None


def clv_of(selection, odds, p):
    """Protocol definition: odds x closing probability - 1. For draw no bet p is conditional on no draw,
    so this is the comparison with the fair DNB price (1 / p)."""
    return odds * p - 1


def summarize_real(items):
    settled = [b for b in items if b['profit'] is not None]
    with_clv = [b for b in settled if b['clv'] is not None]
    stake, profit = sum(b['stake'] for b in settled), sum(b['profit'] for b in settled)
    out = {'bets': len(items), 'settled': len(settled), 'meanOdds': float(np.mean([b['odds'] for b in items])) if items else None,
           'stakeEuro': round(stake, 2), 'profitEuro': round(profit, 2), 'roi': profit / stake if stake else None,
           'withClv': len(with_clv), 'clvSource': dict(defaultdict(int, {s: sum(1 for b in with_clv if b['clvSource'] == s)
                                                                      for s in {b['clvSource'] for b in with_clv}}))}
    if with_clv:
        clv = np.array([b['clv'] for b in with_clv])
        out['clv'] = float(clv.mean())
        if len(with_clv) >= 20:
            ci = base.boot(clv, [b['block'] for b in with_clv])
            out['clvCi95'], out['clvVerdict'] = ci, base.verdict(ci)
        expected = sum(b['stake'] * b['clv'] for b in with_clv)
        real = sum(b['profit'] for b in with_clv)
        out['decomposition'] = {'profitEuroWithClv': round(real, 2), 'expectedAtClosingEuro': round(expected, 2),
                                'luckEuro': round(real - expected, 2)}
    return out


def analysis_one():
    rows = [json.loads(l) for l in (ROOT / 'artifacts/a-strategy-comparison/real-bets.jsonl').read_text(encoding='utf-8').splitlines() if l]
    by_set = defaultdict(list)
    for r in rows:
        p, source = closing_probability(r['selection'], r['closing']) if r['closing'] else (None, None)
        if r['status'] == 'PENDING':
            r['profit'] = None
        week = date.fromisoformat(r['kickoffAt'][:10]).isocalendar() if r['kickoffAt'] else (0, 0)
        by_set[r['set']].append({**r, 'clv': clv_of(r['selection'], r['odds'], p) if p is not None else None, 'clvSource': source,
                                 'block': f"{r['competition']}|{week[0]}-{week[1]:02d}",
                                 'market': market_of(r['selection'])})
    out = {}
    for name, items in by_set.items():
        entry = {'total': summarize_real(items),
                 'unlinked': {reason: n for reason, n in
                              defaultdict(int, {k: sum(1 for b in items if b['joinReason'] == k) for k in {b['joinReason'] for b in items if b['joinReason']}}).items()}}
        entry['byMarket'] = {m: summarize_real([b for b in items if b['market'] == m]) for m in sorted({b['market'] for b in items})}
        out[name] = entry
    return out


def market_of(selection):
    if selection in ('homeWin', 'draw', 'awayWin'):
        return '1X2'
    if selection.startswith('dnb_'):
        return 'Draw no bet'
    if selection.startswith('double_chance'):
        return 'Doppia chance'
    if selection in ('over25', 'under25'):
        return 'Over/Under 2,5'
    if selection.startswith(('over', 'under')):
        return 'Over/Under altre linee'
    if selection.startswith('btts'):
        return 'BTTS'
    if selection.startswith('cards'):
        return 'Cartellini'
    return 'Altro'


# ---------------------------------------------------------------- analysis 2
def analysis_two():
    all_rows = [json.loads(l) for l in (ROOT / 'artifacts/market-benchmark/dataset.jsonl').read_text(encoding='utf-8').splitlines() if l]
    with_model = [r for r in all_rows if r['model'] is not None]
    pe_rows = [json.loads(l) for l in (ROOT / 'artifacts/price-edge/rows.jsonl').read_text(encoding='utf-8').splitlines() if l]
    books = it.csv_books(with_model, pe_rows)
    matches, per_season = [], defaultdict(int)
    for r in with_model:
        if r['season'] not in mb.EVAL_SEASONS:
            continue
        p = r['prices']
        if not all(base.complete(p[s]) for s in ('b365Open', 'pinOpen', 'pinClose')) or not base.complete(books.get(r['matchId'], {}).get('max')):
            continue
        per_season[r['season']] += 1
        itp = books[r['matchId']]['italian']
        week = date.fromisoformat(r['kickoffAt'][:10]).isocalendar()
        matches.append({'matchId': r['matchId'], 'league': r['competition'], 'season': r['season'], 'kickoffAt': r['kickoffAt'],
                        'block': f"{r['competition']}|{week[0]}-{week[1]:02d}", 'h': r['homeGoals'], 'a': r['awayGoals'],
                        'b365': p['b365Open'], 'italian': {k: max(itp[k].values()) if itp[k] else None for k in KEYS},
                        'pinOpen': base.no_vig5(p['pinOpen'], 'shin'), 'pinClose': base.no_vig5(p['pinClose'], 'shin')})
    out = {}
    for source, label in (('b365', 'Bet365'), ('italian', 'Migliore fra Bet365, bwin, William Hill')):
        for t in TOLERANCES:
            bets = []
            for m in matches:
                price = m[source]
                eligible = [k for k in KEYS if price.get(k) and price[k] >= 1.30]
                if not eligible:
                    continue
                k = max(eligible, key=lambda x: m['pinOpen'][x])
                if price[k] < (1 + t) / m['pinOpen'][k]:
                    continue
                ok = base.won(k, m['h'], m['a'])
                bets.append({'matchId': m['matchId'], 'kickoffAt': m['kickoffAt'], 'block': m['block'], 'league': m['league'],
                             'season': m['season'], 'key': k, 'odds': price[k], 'p': m['pinOpen'][k], 'pClose': m['pinClose'][k],
                             'won': ok, 'profit': price[k] - 1 if ok else -1.0, 'clv': price[k] * m['pinClose'][k] - 1})
            per_year = {s: sum(1 for b in bets if b['season'] == s) / per_season[s] * it.SEASON_MATCHES for s in sorted(per_season)}
            out[f'{label}|{t:+.0%}'] = {'total': base.summarize(bets), 'betsPerYear': float(np.mean(list(per_year.values()))),
                                        'betsPerYearBySeason': per_year,
                                        'season': {s: base.summarize([b for b in bets if b['season'] == s]) for s in sorted(per_season)}}
    return {'matches': len(matches), 'replayMatchesPerSeason': dict(per_season), 'curve': out}


def main():
    sha = hashlib.sha256((HERE / 'PROTOCOLLO-CLV-FREQUENZA.md').read_bytes()).hexdigest()
    result = {'protocolSha256': sha, 'analysis1': analysis_one(), 'analysis2': analysis_two()}
    out = ROOT / 'artifacts/a-strategy-comparison/results-clv-frequenza.json'
    out.write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'protocolSha256': sha, 'matches': result['analysis2']['matches']}))


if __name__ == '__main__':
    main()
