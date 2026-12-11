"""Checks 1 and 2 of PROTOCOLLO-3B-ITALIA.md: model versus Pinnacle choice, and best Italian (ADM) price.

Same inputs and match set as analyze.py. Output: aggregate JSON with the SHA-256 of both protocols.
"""
import argparse
import hashlib
import json
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

import importlib.util

import numpy as np

# analyze.py of this folder, loaded under its own name: it imports the benchmark module called "analyze".
_spec = importlib.util.spec_from_file_location('strategy_base', Path(__file__).resolve().parent / 'analyze.py')
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)

ROOT, HERE, KEYS, mb = base.ROOT, base.HERE, base.KEYS, base.mb
ITALIAN_1X2 = ('B365', 'BW', 'WH')       # ADM-licensed bookmakers present in the CSVs
SEASON_MATCHES = 1752                    # 5 leagues, one season


def csv_books(dataset_rows, pe_rows):
    """Per match: Max opening and the Italian opening prices per bookmaker, joined as in analyze.max_prices."""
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
        if len(hits) != 1:
            continue
        m = hits[0]
        italian = {}
        for k, i in (('homeWin', 0), ('draw', 1), ('awayWin', 2)):
            italian[k] = {b: m['x12'][b]['open'][i] for b in ITALIAN_1X2
                          if b in m['x12'] and m['x12'][b]['open'] and all(m['x12'][b]['open'])}
        for k, i in (('over25', 0), ('under25', 1)):
            b = m['ou25'].get('B365')
            italian[k] = {'B365': b['open'][i]} if b and b['open'] and all(b['open']) else {}
        out[r['matchId']] = {'max': dict(zip(KEYS, m['x12']['Max']['open'] + m['ou25']['Max']['open'])), 'italian': italian}
    return out


def pick(match, source, chooser):
    """3b with the outcome chosen by 'A' (calibrated model) or 'P' (Pinnacle opening, Shin)."""
    price = match[source]
    eligible = [k for k in KEYS if price.get(k) and price[k] >= 1.30]
    if not eligible:
        return None
    prob = match['model'] if chooser == 'A' else match['pinOpen']
    k = max(eligible, key=lambda x: prob[x])
    if price[k] < 1 / match['pinOpen'][k]:
        return None
    return k, price[k], match['model'][k], match['bookOf'].get(source, {}).get(k)


def bet(m, k, odds, p, book):
    ok = base.won(k, m['h'], m['a'])
    return {'matchId': m['matchId'], 'kickoffAt': m['kickoffAt'], 'block': m['block'], 'league': m['league'],
            'season': m['season'], 'key': k, 'odds': odds, 'p': p, 'pClose': m['pinClose'][k], 'won': ok,
            'profit': odds - 1 if ok else -1.0, 'clv': odds * m['pinClose'][k] - 1, 'book': book}


def grouped(bets):
    entry = {'total': base.summarize(bets)}
    for field in ('league', 'season'):
        entry[field] = {v: base.summarize([b for b in bets if b[field] == v]) for v in sorted({b[field] for b in bets})}
    return entry


def paired(matches, bets_a, bets_p):
    """Per-match difference A minus P (0 when a strategy does not bet), block bootstrap CI."""
    ia, ip = {b['matchId']: b for b in bets_a}, {b['matchId']: b for b in bets_p}
    out = {}
    for metric in ('profit', 'clv'):
        diff = [(ia[m['matchId']][metric] if m['matchId'] in ia else 0.) - (ip[m['matchId']][metric] if m['matchId'] in ip else 0.)
                for m in matches]
        ci = base.boot(diff, [m['block'] for m in matches])
        out[metric] = {'meanPerMatch': float(np.mean(diff)), 'ci95': ci, 'verdict': base.verdict(ci),
                       'totalUnits': float(np.sum(diff))}
    same = [k for k in ia if k in ip and ia[k]['key'] == ip[k]['key']]
    diff_key = [k for k in ia if k in ip and ia[k]['key'] != ip[k]['key']]
    out['overlap'] = {'stessoEsito': base.summarize([ia[k] for k in same]),
                      'esitoDiverso_A': base.summarize([ia[k] for k in diff_key]),
                      'esitoDiverso_P': base.summarize([ip[k] for k in diff_key]),
                      'soloA': base.summarize([ia[k] for k in ia if k not in ip]),
                      'soloP': base.summarize([ip[k] for k in ip if k not in ia])}
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dataset', type=Path, default=ROOT / 'artifacts/market-benchmark/dataset.jsonl')
    parser.add_argument('--price-edge-rows', type=Path, default=ROOT / 'artifacts/price-edge/rows.jsonl')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/a-strategy-comparison/results-italia.json')
    args = parser.parse_args()
    sha = {name: hashlib.sha256((HERE / name).read_bytes()).hexdigest() for name in ('PROTOCOLLO.md', 'PROTOCOLLO-3B-ITALIA.md')}

    all_rows = [json.loads(line) for line in args.dataset.read_text(encoding='utf-8').splitlines() if line]
    with_model = [r for r in all_rows if r['model'] is not None]
    _, cal, recipe = mb.calibrated_model(with_model)
    pe_rows = [json.loads(line) for line in args.price_edge_rows.read_text(encoding='utf-8').splitlines() if line]
    books = csv_books(with_model, pe_rows)

    matches, replay_per_season = [], defaultdict(int)
    for i, r in enumerate(with_model):
        if r['season'] not in mb.EVAL_SEASONS:
            continue
        p = r['prices']
        if not all(base.complete(p[s]) for s in ('b365Open', 'pinOpen', 'pinClose')) or not base.complete(books.get(r['matchId'], {}).get('max')):
            continue
        replay_per_season[r['season']] += 1
        it = books[r['matchId']]['italian']
        best_it = {k: max(it[k].values()) if it[k] else None for k in KEYS}
        week = date.fromisoformat(r['kickoffAt'][:10]).isocalendar()
        matches.append({'matchId': r['matchId'], 'league': r['competition'], 'season': r['season'], 'kickoffAt': r['kickoffAt'],
                        'block': f"{r['competition']}|{week[0]}-{week[1]:02d}", 'h': r['homeGoals'], 'a': r['awayGoals'],
                        'model': dict(zip(KEYS, cal[i, base.CAL_INDEX])), 'max': books[r['matchId']]['max'], 'italian': best_it,
                        'bookOf': {'italian': {k: '+'.join(b for b, v in it[k].items() if v == best_it[k]) for k in KEYS if it[k]},
                                   'max': {k: 'Max' for k in KEYS}},
                        'pinOpen': base.no_vig5(p['pinOpen'], 'shin'), 'pinClose': base.no_vig5(p['pinClose'], 'shin')})

    result = {'protocolSha256': sha, 'calibration': recipe, 'scope': {'evaluatedMatches': len(matches),
              'replayMatchesPerSeason': dict(replay_per_season), 'italianBooksCsv': list(ITALIAN_1X2) + ['B365 (Over/Under 2,5)']},
              'check1': {}, 'check2': {}}
    for source, label in (('max', 'Migliore quota (Max)'), ('italian', 'Migliore quota italiana (B365/BW/WH)')):
        sets = {}
        for chooser in ('A', 'P'):
            sets[chooser] = [bet(m, *pk) for m in matches if (pk := pick(m, source, chooser)) is not None]
            result['check1'][f'3b-{chooser}|{label}'] = grouped(sets[chooser])
        result['check1'][f'appaiato A-P|{label}'] = paired(matches, sets['A'], sets['P'])
        if source == 'italian':
            entry = grouped(sets['A'])
            entry['betsPerYear'] = {s: (sum(1 for b in sets['A'] if b['season'] == s) / replay_per_season[s] * SEASON_MATCHES)
                                    for s in sorted(replay_per_season)}
            entry['byBookmaker'] = dict(sorted(defaultdict(int, {k: sum(1 for b in sets['A'] if b['book'] == k)
                                                                 for k in {b['book'] for b in sets['A']}}).items()))
            result['check2'] = entry
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'protocolSha256': sha, **result['scope']}, ensure_ascii=False))


if __name__ == '__main__':
    main()
