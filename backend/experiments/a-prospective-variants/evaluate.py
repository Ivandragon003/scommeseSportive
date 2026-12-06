"""Apply the already fitted candidates to one batch. No outcome, fit or selection."""
import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import linprog
from scipy.special import expit, logit
from scipy.stats import nbinom

import frozen_goals as goals


HERE = Path(__file__).resolve().parent
PLATT = json.loads((HERE / 'frozen-goals.json').read_bytes())
CONTROLS = json.loads((HERE / 'frozen-controls.json').read_bytes())
LINES = ('05', '15', '25', '35', '45')
SHOT_LINES = CONTROLS['shotRecipe']['lines']
if goals.canonical_sha256({k: v for k, v in PLATT.items() if k != 'recipeSha256'}) != PLATT['recipeSha256']:
    raise ValueError('frozen_platt_payload_mismatch')


def event_atom(home, away):
    return (1, home > away, home == away, home < away, home * away > 0,
            *(home + away > k for k in range(5)))


# For totals >=5 every attainable (winner, BTTS) combination already occurs
# on this grid, including a positive draw. Low totals are represented exactly.
ATOMS = np.array(sorted({event_atom(h, a) for h in range(7) for a in range(7)}),
                 dtype=float).T


def check_goal_events(vector):
    values = [vector[k] for k in goals.KEYS]
    goals.validate_vector(values)
    if (abs(sum(values[:3]) - 1) > 1e-8 or
            abs(vector['btts'] + vector['bttsNo'] - 1) > 1e-8 or
            any(abs(vector['over' + k] + vector['under' + k] - 1) > 1e-8 for k in LINES)):
        raise ValueError('incoherent_goal_marginals')
    b = np.array([1, *values[:3], vector['btts'], *(vector['over' + k] for k in LINES)])
    result = linprog(np.zeros(ATOMS.shape[1]), A_eq=ATOMS, b_eq=b, bounds=(0, None),
                     method='highs', options={'primal_feasibility_tolerance': 1e-9})
    if not result.success or result.x.min() < -1e-9 or np.max(np.abs(ATOMS @ result.x - b)) > 1e-8:
        raise ValueError('no_common_score_distribution')


def derived(vector):
    h, d, a = (vector[key] for key in goals.KEYS[:3])
    return {'double_chance_1x': h + d, 'double_chance_x2': d + a, 'double_chance_12': h + a,
            'dnb_home': h / (h + a) if h + a else None,
            'dnb_away': a / (h + a) if h + a else None}


def evaluate_goals(item):
    raw = {k: item['raw'][k] for k in goals.KEYS}
    check_goal_events(raw)
    iso = goals.project([item['nativeIsotonic'][k] for k in goals.KEYS])
    isotonic = dict(zip(goals.KEYS, iso, strict=True))
    curves = goals.coefficients(PLATT, item['competition'])
    estimates = [goals.mapper(raw[k], c) for k, c in zip(goals.KEYS, curves, strict=True)]
    platt = dict(zip(goals.KEYS, goals.project(estimates), strict=True))
    variants = {'raw': raw, 'isotonic': isotonic, 'platt': platt}
    for arm, vector in variants.items():
        try:
            check_goal_events(vector)
        except ValueError as exc:
            raise ValueError(f'{arm}_{exc}') from exc
    operational = {'status': 'unavailable', 'reason': 'operational_profile_or_vector_unverified'}
    if item.get('operationalIsotonic') is not None:
        ov = dict(zip(goals.KEYS, goals.project([item['operationalIsotonic'][k] for k in goals.KEYS]), strict=True))
        try:
            check_goal_events(ov)
            operational = {'status': 'predicted', 'probabilities': ov}
        except ValueError as exc:
            operational = {'status': 'unavailable', 'reason': str(exc)}
    return {'status': 'predicted', 'probabilities': variants, 'operationalIsotonic': operational,
            'derivedProbabilities': {arm: derived(v) for arm, v in variants.items()}}


def shot_vector(overs):
    keys = [str(int(k * 10)) for k in SHOT_LINES]
    return {prefix + k: float(p if prefix == 'shotsOver' else 1 - p)
            for k, p in zip(keys, overs, strict=True) for prefix in ('shotsOver', 'shotsUnder')}


def evaluate_shots(item):
    if item.get('featureError'):
        raise ValueError(item['featureError'])
    raw = [item['raw']['shotsOver' + str(int(k * 10))] for k in SHOT_LINES]
    for key, p in shot_vector(raw).items():
        if not goals.is_probability(item['raw'].get(key)) or abs(p - item['raw'][key]) > 1e-8:
            raise ValueError('incoherent_shot_marginals')
    if any(raw[i] < raw[i + 1] for i in range(len(raw) - 1)):
        raise ValueError('incoherent_shot_thresholds')
    # Same frozen ridge-logit, PAVA, clipping and NB2 survival as shots/model.py.
    curves = CONTROLS['shotControl']
    calibrated = [expit(c['slope'] * logit(np.clip(p, 1e-8, 1 - 1e-8)) + c['intercept'])
                  for c, p in zip(curves, raw, strict=True)]
    platt = np.clip(goals.isotonic_decreasing(calibrated), 1e-8, 1 - 1e-8)
    mean = item['meanNB']
    alpha = CONTROLS['shotRecipe']['distributionParameters']['globalAlpha']
    nb = np.clip(nbinom.sf(np.floor(SHOT_LINES), 1 / alpha, 1 / (1 + alpha * mean)),
                 1e-8, 1 - 1e-8)
    if not math.isfinite(mean) or mean <= 0 or not np.isfinite(nb).all():
        raise ValueError('invalid_shot_mean')
    return {'status': 'predicted',
            'probabilities': {'raw': shot_vector(raw), 'platt': shot_vector(platt), 'nb': shot_vector(nb)},
            'means': {'raw': item.get('meanA0'), 'nb': mean}, 'fitHash': item['fitHash']}


def evaluate(item):
    result = {}
    for key, method in [('goals', evaluate_goals), ('shots', evaluate_shots)]:
        try:
            result[key] = method(item)
        except KeyError:
            result[key] = {'status': 'unavailable', 'reason': 'incomplete_vector'}
        except ValueError as exc:
            result[key] = {'status': 'unavailable', 'reason': str(exc)}
    return result


def feasible_quoted_events(rows):
    matrices = {}
    for row in rows:
        key = row['selection']
        for arm, p in row['probabilities'].items():
            groups = matrices.setdefault(arm, {})
            if key in groups and abs(groups[key] - p) > 1e-8:
                return False
            groups[key] = p
    names = ('mass', 'homeWin', 'draw', 'awayWin', 'btts', *('over' + k for k in LINES))
    for probabilities in matrices.values():
        equations, entries = [ATOMS[0]], [1]
        shot_bounds = {}
        for key, p in probabilities.items():
            if key.startswith('shots'):
                line = int(key.removeprefix('shotsOver').removeprefix('shotsUnder'))
                over = p if key.startswith('shotsOver') else 1 - p
                if line in shot_bounds and abs(shot_bounds[line] - over) > 1e-8:
                    return False
                shot_bounds[line] = over
                continue
            if key == 'bttsNo':
                key, p = 'btts', 1 - p
            elif key.startswith('under'):
                key, p = 'over' + key[5:], 1 - p
            equations.append(ATOMS[names.index(key)])
            entries.append(p)
        thresholds = [p for _, p in sorted(shot_bounds.items())]
        if any(b > a + 1e-8 for a, b in zip(thresholds, thresholds[1:])):
            return False
        result = linprog(np.zeros(ATOMS.shape[1]), A_eq=equations, b_eq=entries, bounds=(0, None),
                         method='highs', options={'primal_feasibility_tolerance': 1e-9})
        if not result.success or np.max(np.abs(np.array(equations) @ result.x - entries)) > 1e-8:
            return False
    return True


def reconcile_quote_board(rows):
    results = [{'reason': 'incomplete_paired_market_group'} for _ in rows]
    groups = {}
    for index, row in enumerate(rows):
        q = row['quote']
        groups.setdefault((q['market'], q.get('line'), q['updatedAt'], q['capturedAt']), []).append(index)
    for (market, line, _, _), indices in groups.items():
        expected = ('home','draw','away') if market == '1x2' else (('yes','no') if market == 'btts' else ('over','under'))
        sides = {rows[i]['quote']['side']: i for i in indices}
        if set(sides) != set(expected) or len(indices) != len(expected):
            continue
        indices = [sides[s] for s in expected]
        for i in indices:
            results[i] = {'probabilities': {}}
        for arm in rows[indices[0]]['probabilities']:
            v = [rows[i]['probabilities'][arm] for i in indices]
            if market == '1x2':
                projected = [p / sum(v) for p in v]
            else:
                first = (v[0] + 1 - v[1]) / 2
                projected = [first, 1 - first]
            for i, p in zip(indices, projected, strict=True):
                results[i]['probabilities'][arm] = p
    valid = [i for i, item in enumerate(results) if 'probabilities' in item]
    if not valid:
        return results
    # Do not silently merge two distinct observed updates of the same leg.
    indexed = {rows[i]['selection']: i for i in valid}
    if len(indexed) != len(valid):
        return [{'reason': 'multiple_price_updates_for_same_board_selection'} if i in valid else v
                for i, v in enumerate(results)]
    for prefix, complement, suffixes in [('over','under',LINES), ('shotsOver','shotsUnder',('155','205','255'))]:
        present = [k for k in suffixes if prefix + k in indexed and complement + k in indexed]
        for arm in results[valid[0]]['probabilities']:
            seq = [results[indexed[prefix + k]]['probabilities'][arm] for k in present]
            for k, p in zip(present, goals.isotonic_decreasing(seq), strict=True):
                results[indexed[prefix + k]]['probabilities'][arm] = p
                results[indexed[complement + k]]['probabilities'][arm] = 1 - p
    if not feasible_quoted_events([{'selection': rows[i]['selection'], **results[i]} for i in valid]):
        return [{'reason':'incoherent_reconciled_blended_marginals'} if i in valid else v
                for i, v in enumerate(results)]
    return results


if __name__ == '__main__':
    operation = {'--quote-feasibility': feasible_quoted_events, '--quote-reconcile': reconcile_quote_board}.get(
        sys.argv[1] if len(sys.argv) > 1 else '', evaluate)
    print(json.dumps([operation(item) for item in json.load(sys.stdin)], allow_nan=False, separators=(',', ':')))
