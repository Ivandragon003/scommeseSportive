"""Model A versus market: log loss/Brier, encompassing test and blend weight (Analyses 1 and 2).

Input: artifacts/market-benchmark/dataset.jsonl from extract.cjs. Output: aggregate JSON and SVG only.
Leakage rules: model probabilities come from the chronological A replay (fit on earlier matches only).
Goal calibration for season s uses only seasons before s; every weight or regression evaluated on a
season is estimated on earlier seasons. Closing prices are a reference, never an executable price.
"""
import argparse
import json
import math
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import numpy as np
from scipy.optimize import brentq, minimize

ROOT = Path(__file__).resolve().parents[3]
RECIPE = ROOT / 'backend/experiments/a-prospective-variants/frozen-goals.json'
SCORE_KEYS = ['homeWin', 'draw', 'awayWin', 'over05', 'under05', 'over15', 'under15', 'over25', 'under25',
              'over35', 'under35', 'over45', 'under45', 'btts', 'bttsNo']
SEASONS = ['2022/2023', '2023/2024', '2024/2025', '2025/2026']
EVAL_SEASONS = SEASONS[1:]          # 2022/23 has no earlier season for calibration
BOOKS = {'avgClose': 'Media chiusura', 'b365Close': 'Bet365 chiusura', 'pinClose': 'Pinnacle chiusura',
         'avgOpen': 'Media apertura', 'b365Open': 'Bet365 apertura'}
EPS = 1e-6
REPS = 2000
GRID = np.round(np.arange(0, 1.0001, 0.02), 2)
# EnhancedMarketAnalysis base EV thresholds (before richness/adaptive adjustments).
EV_THRESHOLD = {'homeWin': .030, 'draw': .030, 'awayWin': .030, 'over25': .028, 'under25': .045}


# ---------------------------------------------------------------- calibration (same recipe as production)
def logit(p):
    p = np.clip(p, EPS, 1 - EPS)
    return np.log(p / (1 - p))


def expit(z):
    return 1 / (1 + np.exp(-z))


def fit_platt(p, y, min_rows=120, min_class=12):
    if len(p) < min_rows or min(y.sum(), (1 - y).sum()) < min_class:
        return 1.0, 0.0
    x = logit(p)

    def objective(c):
        z = x * c[0] + c[1]
        d = c - (1., 0.)
        r = expit(z) - y
        return np.mean(np.logaddexp(0, z) - y * z) + .001 * (d @ d), np.array([np.mean(r * x), r.mean()]) + .002 * d
    fit = minimize(objective, [1., 0.], jac=True, method='L-BFGS-B', bounds=((0, None), (None, None)))
    return float(fit.x[0]), float(fit.x[1])


def apply_platt(raw, coefs):
    out = np.empty_like(raw)
    for j, (a, b) in enumerate(coefs):
        p = raw[:, j]
        identity = (a == 1 and b == 0) | (p == 0) | (p == 1)
        out[:, j] = np.where(identity, p, expit(a * logit(p) + b))
    return out


def project(v):
    v = v.copy()
    v[:, :3] /= v[:, :3].sum(axis=1, keepdims=True)
    overs = np.column_stack([(v[:, i] + 1 - v[:, i + 1]) / 2 for i in range(3, 13, 2)])
    for r in range(len(overs)):          # non-increasing PAVA per row
        blocks = []
        for x in overs[r]:
            blocks.append([x, 1])
            while len(blocks) > 1 and blocks[-2][0] / blocks[-2][1] < blocks[-1][0] / blocks[-1][1]:
                s, n = blocks.pop()
                blocks[-1][0] += s
                blocks[-1][1] += n
        overs[r] = [s / n for s, n in blocks for _ in range(n)]
    for k, i in enumerate(range(3, 13, 2)):
        v[:, i], v[:, i + 1] = overs[:, k], 1 - overs[:, k]
    yes = (v[:, 13] + 1 - v[:, 14]) / 2
    v[:, 13], v[:, 14] = yes, 1 - yes
    return v


def outcomes15(h, a):
    t = h + a
    row = [h > a, h == a, h < a]
    for line in (.5, 1.5, 2.5, 3.5, 4.5):
        row += [t > line, t < line]
    row += [h > 0 and a > 0, not (h > 0 and a > 0)]
    return [float(x) for x in row]


def calibrated_model(rows):
    """Season s: Platt pooled per outcome, fit on season s-1 only (2024/25+: the frozen production recipe)."""
    frozen = json.loads(RECIPE.read_text(encoding='utf-8'))
    frozen_coefs = [(frozen['pooledSelection'][k]['slope'], frozen['pooledSelection'][k]['intercept']) for k in SCORE_KEYS]
    by_season = defaultdict(list)
    for i, r in enumerate(rows):
        by_season[r['season']].append(i)
    raw = np.array([r['model']['raw'] for r in rows], float)
    y15 = np.array([outcomes15(r['homeGoals'], r['awayGoals']) for r in rows])
    cal = np.full_like(raw, np.nan)
    recipe = {}
    for s in EVAL_SEASONS:
        idx = by_season[s]
        if s == '2023/2024':
            prev = by_season['2022/2023']
            coefs = [fit_platt(raw[prev, j][(raw[prev, j] > 0) & (raw[prev, j] < 1)],
                               y15[prev, j][(raw[prev, j] > 0) & (raw[prev, j] < 1)]) for j in range(15)]
            recipe[s] = 'Platt fit sul 2022/23'
        else:
            coefs = frozen_coefs
            recipe[s] = 'ricetta congelata in produzione (fit 2023/24)'
        cal[idx] = project(apply_platt(raw[idx], coefs))
    return raw, cal, recipe


# ---------------------------------------------------------------- market probabilities
def no_vig(odds, method):
    q = 1 / np.asarray(odds, float)
    if method == 'proportional':
        return q / q.sum()
    if method == 'power':
        k = brentq(lambda k: (q ** k).sum() - 1, .5, 3)
        return q ** k
    if method == 'shin':
        s = q.sum()

        def probs(z):
            return (np.sqrt(z ** 2 + 4 * (1 - z) * q ** 2 / s) - z) / (2 * (1 - z))
        z = brentq(lambda z: probs(z).sum() - 1, 0, .4) if s > 1 else 0.
        p = probs(z)
        return p / p.sum()
    raise ValueError(method)


def market(rows, book, method='proportional'):
    one, ou = [], []
    for r in rows:
        pr = r['prices'][book]
        h = [pr['homeWin'], pr['draw'], pr['awayWin']]
        o = [pr['over25'], pr['under25']]
        one.append(no_vig(h, method) if all(h) else [np.nan] * 3)
        ou.append(no_vig(o, method)[0] if all(o) else np.nan)
    return np.array(one), np.array(ou)


# ---------------------------------------------------------------- scores and bootstrap
def ll_1x2(p, y):
    return -np.log(np.clip((p * y).sum(axis=1), EPS, 1))


def brier_1x2(p, y):
    return ((p - y) ** 2).sum(axis=1)


def ll_bin(p, y):
    p = np.clip(p, EPS, 1 - EPS)
    return -(y * np.log(p) + (1 - y) * np.log(1 - p))


def blocks(rows):
    keys = [f"{r['competition']}|{datetime.fromisoformat(r['kickoffAt'].replace('Z', '+00:00')).strftime('%G-%V')}" for r in rows]
    _, ids = np.unique(keys, return_inverse=True)
    return ids


def boot_mean_diff(diff, block_ids, reps=REPS, seed=20261209):
    n_blocks = block_ids.max() + 1
    sums = np.bincount(block_ids, weights=diff, minlength=n_blocks)
    counts = np.bincount(block_ids, minlength=n_blocks)
    draws = np.random.default_rng(seed).integers(n_blocks, size=(reps, n_blocks))
    stats = sums[draws].sum(axis=1) / counts[draws].sum(axis=1)
    lo, hi = np.quantile(stats, [.025, .975])
    return {'delta': float(diff.mean()), 'ci95': [float(lo), float(hi)],
            'verdict': 'modello migliore' if hi < 0 else 'mercato migliore' if lo > 0 else 'non dimostrato'}


def compare_scores(model_loss, market_loss, rows, block_ids):
    out = {'n': int(len(model_loss)), 'model': float(model_loss.mean()), 'market': float(market_loss.mean()),
           'modelMinusMarket': boot_mean_diff(model_loss - market_loss, block_ids)}
    return out


# ---------------------------------------------------------------- analysis 1
def analysis_one(rows, cal, y1x2, yov, block_ids, groups):
    res = {}
    for book in BOOKS:
        m1, mo = market(rows, book)
        ok1, oko = ~np.isnan(m1).any(axis=1), ~np.isnan(mo)
        entry = {}
        for name, sel in groups.items():
            s1, so = sel & ok1, sel & oko
            if s1.sum() < 50:
                continue
            entry[name] = {
                '1X2': {'logLoss': compare_scores(ll_1x2(cal[s1, :3], y1x2[s1]), ll_1x2(m1[s1], y1x2[s1]), None, block_ids[s1]),
                        'brier': compare_scores(brier_1x2(cal[s1, :3], y1x2[s1]), brier_1x2(m1[s1], y1x2[s1]), None, block_ids[s1])},
                'over25': {'logLoss': compare_scores(ll_bin(cal[so, 7], yov[so]), ll_bin(mo[so], yov[so]), None, block_ids[so]),
                           'brier': compare_scores((cal[so, 7] - yov[so]) ** 2, (mo[so] - yov[so]) ** 2, None, block_ids[so])},
            }
        res[book] = entry
    # margin-removal sensitivity on the main reference
    sens = {}
    for method in ('proportional', 'shin', 'power'):
        m1, mo = market(rows, 'avgClose', method)
        sens[method] = {'1X2': float(ll_1x2(m1, y1x2).mean()), 'over25': float(ll_bin(mo, yov).mean())}
    res['marginMethodsAvgClose'] = sens
    return res


def fit_logistic(xm, xs, y):
    X = np.column_stack([np.ones_like(xm), xm] + ([xs] if xs is not None else []))

    def f(b):
        z = X @ b
        return np.mean(np.logaddexp(0, z) - y * z), X.T @ (expit(z) - y) / len(y)
    return minimize(f, np.r_[0., 1., np.zeros(X.shape[1] - 2)], jac=True, method='BFGS').x


def encompassing(rows, cal, y1x2, yov, block_ids, seasons, book):
    m1, mo = market(rows, book)
    heads = {'1': (m1[:, 0], cal[:, 0], y1x2[:, 0]), 'X': (m1[:, 1], cal[:, 1], y1x2[:, 1]),
             '2': (m1[:, 2], cal[:, 2], y1x2[:, 2]), 'Over 2,5': (mo, cal[:, 7], yov)}
    out = {}
    for head, (pm, ps, y) in heads.items():
        ok = ~np.isnan(pm)
        xm, xs, yy, b, sea = logit(pm[ok]), logit(ps[ok]), y[ok], block_ids[ok], seasons[ok]
        coef = fit_logistic(xm, xs, yy)
        n_blocks = b.max() + 1
        rng = np.random.default_rng(7)
        member = [np.flatnonzero(b == k) for k in range(n_blocks)]
        boots = []
        for _ in range(400):
            pick = np.concatenate([member[k] for k in rng.integers(n_blocks, size=n_blocks)])
            boots.append(fit_logistic(xm[pick], xs[pick], yy[pick]))
        lo, hi = np.quantile(np.array(boots), [.025, .975], axis=0)
        # Temporal validation: fit on earlier seasons, score the next one.
        oos_comb, oos_mkt, oos_raw, oos_b = [], [], [], []
        for k, s in enumerate(EVAL_SEASONS[1:], start=1):
            train, test = np.isin(sea, EVAL_SEASONS[:k]), sea == s
            cc = fit_logistic(xm[train], xs[train], yy[train])
            cm = fit_logistic(xm[train], None, yy[train])
            oos_comb.append(ll_bin(expit(cc[0] + cc[1] * xm[test] + cc[2] * xs[test]), yy[test]))
            oos_mkt.append(ll_bin(expit(cm[0] + cm[1] * xm[test]), yy[test]))
            oos_raw.append(ll_bin(pm[ok][test], yy[test]))
            oos_b.append(b[test])
        comb, mkt, raw_m, bb = map(np.concatenate, (oos_comb, oos_mkt, oos_raw, oos_b))
        out[head] = {'n': int(ok.sum()), 'alpha': float(coef[0]),
                     'betaMarket': {'value': float(coef[1]), 'ci95': [float(lo[1]), float(hi[1])]},
                     'betaModel': {'value': float(coef[2]), 'ci95': [float(lo[2]), float(hi[2])],
                                   'verdict': 'aggiunge informazione' if lo[2] > 0 else 'non dimostrato' if hi[2] >= 0 else 'segno opposto'},
                     'outOfSample': {'seasons': EVAL_SEASONS[1:], 'n': int(len(comb)), 'combined': float(comb.mean()),
                                     'marketRecalibrated': float(mkt.mean()), 'marketRaw': float(raw_m.mean()),
                                     'combinedMinusMarketRaw': boot_mean_diff(comb - raw_m, bb),
                                     'combinedMinusMarketRecalibrated': boot_mean_diff(comb - mkt, bb)}}
    return out


def reliability(cal, m1, mo, y1x2, yov):
    out = {}
    for head, ps, pm, y in (('1', cal[:, 0], m1[:, 0], y1x2[:, 0]), ('X', cal[:, 1], m1[:, 1], y1x2[:, 1]),
                            ('2', cal[:, 2], m1[:, 2], y1x2[:, 2]), ('Over 2,5', cal[:, 7], mo, yov)):
        ok = ~np.isnan(pm)
        rows = {}
        for name, p in (('modello', ps[ok]), ('mercato', pm[ok])):
            edges = np.quantile(p, np.linspace(0, 1, 11))
            ids = np.clip(np.searchsorted(edges, p, side='right') - 1, 0, 9)
            rows[name] = [{'n': int((ids == d).sum()), 'predicted': float(p[ids == d].mean()),
                           'observed': float(y[ok][ids == d].mean())} for d in range(10)]
        out[head] = rows
    return out


def divergence(cal, m1, mo, y1x2, yov, block_ids, threshold=.05):
    out = {}
    for head, ps, pm, y in (('1', cal[:, 0], m1[:, 0], y1x2[:, 0]), ('X', cal[:, 1], m1[:, 1], y1x2[:, 1]),
                            ('2', cal[:, 2], m1[:, 2], y1x2[:, 2]), ('Over 2,5', cal[:, 7], mo, yov),
                            ('Under 2,5', 1 - cal[:, 7], 1 - mo, 1 - yov)):
        ok = ~np.isnan(pm)
        for side, sel in (('modello sopra mercato', ok & (ps - pm > threshold)), ('modello sotto mercato', ok & (pm - ps > threshold))):
            if sel.sum() < 20:
                continue
            out[f'{head} · {side}'] = {
                'n': int(sel.sum()), 'modelMean': float(ps[sel].mean()), 'marketMean': float(pm[sel].mean()),
                'observed': float(y[sel].mean()),
                'logLossModelMinusMarket': boot_mean_diff(ll_bin(ps[sel], y[sel]) - ll_bin(pm[sel], y[sel]), block_ids[sel])}
    return out


# ---------------------------------------------------------------- analysis 2
def pooled(ps, pm, w, log_pool):
    if not log_pool:
        return w * ps + (1 - w) * pm
    if ps.ndim == 1:
        return expit(w * logit(ps) + (1 - w) * logit(pm))
    g = np.exp(w * np.log(np.clip(ps, EPS, 1)) + (1 - w) * np.log(np.clip(pm, EPS, 1)))
    return g / g.sum(axis=1, keepdims=True)


def curve(ps, pm, y, binary, log_pool):
    loss = ll_bin if binary else ll_1x2
    return np.array([loss(pooled(ps, pm, w, log_pool), y).mean() for w in GRID])


def weight_study(rows, cal, y1x2, yov, block_ids, seasons, leagues):
    out = {}
    for book in ('avgOpen', 'b365Open', 'avgClose', 'b365Close'):
        m1, mo = market(rows, book)
        for mkt, ps, pm, y, binary in (('1X2', cal[:, :3], m1, y1x2, False), ('Over/Under 2,5', cal[:, 7], mo, yov, True)):
            ok = ~np.isnan(pm).any(axis=1) if pm.ndim == 2 else ~np.isnan(pm)
            for log_pool in (False, True):
                key = f"{book}|{mkt}|{'log' if log_pool else 'lineare'}"
                c = curve(ps[ok], pm[ok], y[ok], binary, log_pool)
                # bootstrap of the argmin over league-week blocks
                b = block_ids[ok]
                n_blocks = b.max() + 1
                member = [np.flatnonzero(b == k) for k in range(n_blocks)]
                rng = np.random.default_rng(11)
                loss_fn = ll_bin if binary else ll_1x2
                per_w = np.array([loss_fn(pooled(ps[ok], pm[ok], w, log_pool), y[ok]) for w in GRID])
                block_sums = np.stack([np.bincount(b, weights=row, minlength=n_blocks) for row in per_w])
                counts = np.bincount(b, minlength=n_blocks)
                arg = []
                for _ in range(REPS):
                    pick = rng.integers(n_blocks, size=n_blocks)
                    arg.append(GRID[np.argmin(block_sums[:, pick].sum(axis=1) / counts[pick].sum())])
                # chronological choice: w chosen on earlier seasons, scored on the next season
                chrono = []
                for k, s in enumerate(EVAL_SEASONS[1:], start=1):
                    train, test = ok & np.isin(seasons, EVAL_SEASONS[:k]), ok & (seasons == s)
                    w_star = GRID[np.argmin(curve(ps[train], pm[train], y[train], binary, log_pool))]
                    chrono.append({'season': s, 'wChosenOnEarlier': float(w_star),
                                   'logLossAtChosen': float(loss_fn(pooled(ps[test], pm[test], w_star, log_pool), y[test]).mean()),
                                   'logLossMarketOnly': float(loss_fn(pm[test], y[test]).mean()),
                                   'logLossAtW040': float(loss_fn(pooled(ps[test], pm[test], .40, log_pool), y[test]).mean()),
                                   'logLossModelOnly': float(loss_fn(ps[test], y[test]).mean())})
                by_league = {}
                for lg in sorted(set(leagues)):
                    sel = ok & (leagues == lg)
                    by_league[lg] = float(GRID[np.argmin(curve(ps[sel], pm[sel], y[sel], binary, log_pool))])
                out[key] = {'n': int(ok.sum()), 'wOptimal': float(GRID[np.argmin(c)]),
                            'wCi95': [float(np.quantile(arg, .025)), float(np.quantile(arg, .975))],
                            'logLoss': {f'{w:.2f}': float(c[i]) for i, w in enumerate(GRID) if round(w * 50) % 5 == 0},
                            'chronological': chrono, 'wOptimalByLeague': by_league}
    return out


def decisions(rows, cal, y1x2, yov, weights):
    """Bets passing the base EV threshold. Probability blend uses the opening consensus (decision-time
    information); the price is Bet365 opening, a real single-bookmaker quote; CLV is measured against the
    no-vig average closing price, a reference only."""
    mo1, moo = market(rows, 'avgOpen')
    mc1, mco = market(rows, 'avgClose')
    heads = [('homeWin', 0), ('draw', 1), ('awayWin', 2)]
    out = {}
    for label, w in weights.items():
        stats = defaultdict(list)
        for i, r in enumerate(rows):
            po = r['prices']['b365Open']
            cand = []
            if not np.isnan(mo1[i]).any() and not np.isnan(mc1[i]).any():
                blended = w * cal[i, :3] + (1 - w) * mo1[i]
                cand += [(k, blended[j], po[k], mc1[i, j], y1x2[i, j]) for k, j in heads if po[k]]
            if not np.isnan(moo[i]) and not np.isnan(mco[i]) and po['over25'] and po['under25']:
                pb = w * cal[i, 7] + (1 - w) * moo[i]
                cand += [('over25', pb, po['over25'], mco[i], yov[i]), ('under25', 1 - pb, po['under25'], 1 - mco[i], 1 - yov[i])]
            for key, p, odds, p_close, won in cand:
                ev = p * odds - 1
                if ev >= EV_THRESHOLD[key]:
                    stats[key].append((ev, odds * p_close - 1, won * odds - 1))
        summary = {}
        for key, items in sorted(stats.items()):
            a = np.array(items)
            summary[key] = {'bets': int(len(a)), 'meanEv': float(a[:, 0].mean()), 'meanClv': float(a[:, 1].mean()),
                            'flatRoi': float(a[:, 2].mean())}
        allb = np.array([x for items in stats.values() for x in items])
        summary['totale'] = {'bets': int(len(allb)), 'meanEv': float(allb[:, 0].mean()) if len(allb) else None,
                             'meanClv': float(allb[:, 1].mean()) if len(allb) else None,
                             'flatRoi': float(allb[:, 2].mean()) if len(allb) else None}
        out[label] = summary
    return out


def svg_reliability(rel, path):
    w, h, pad = 960, 260, 30
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h + 40}" font-family="sans-serif" font-size="11">']
    for k, (head, data) in enumerate(rel.items()):
        x0 = k * (w // 4) + pad
        size = w // 4 - 2 * pad
        parts.append(f'<rect x="{x0}" y="{pad}" width="{size}" height="{size}" fill="none" stroke="#999"/>')
        parts.append(f'<line x1="{x0}" y1="{pad + size}" x2="{x0 + size}" y2="{pad}" stroke="#ccc" stroke-dasharray="3,3"/>')
        parts.append(f'<text x="{x0}" y="{pad - 8}">{head}: previsto (x) contro osservato (y)</text>')
        for name, color in (('modello', '#c0392b'), ('mercato', '#2471a3')):
            pts = ' '.join(f"{x0 + d['predicted'] * size:.1f},{pad + size - d['observed'] * size:.1f}" for d in data[name])
            parts.append(f'<polyline points="{pts}" fill="none" stroke="{color}" stroke-width="1.6"/>')
            for d in data[name]:
                parts.append(f'<circle cx="{x0 + d["predicted"] * size:.1f}" cy="{pad + size - d["observed"] * size:.1f}" r="2.2" fill="{color}"/>')
    parts.append(f'<text x="{pad}" y="{h + 30}" fill="#c0392b">modello A calibrato</text>'
                 f'<text x="{pad + 160}" y="{h + 30}" fill="#2471a3">mercato (media chiusura, senza margine)</text></svg>')
    Path(path).write_text('\n'.join(parts) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dataset', type=Path, default=ROOT / 'artifacts/market-benchmark/dataset.jsonl')
    parser.add_argument('--output', type=Path, default=ROOT / 'artifacts/market-benchmark/results.json')
    parser.add_argument('--svg', type=Path, default=None)
    args = parser.parse_args()
    all_rows = [json.loads(line) for line in args.dataset.read_text(encoding='utf-8').splitlines() if line]
    with_model = [r for r in all_rows if r['model'] is not None]
    raw, cal, recipe = calibrated_model(with_model)
    keep = [i for i, r in enumerate(with_model) if r['season'] in EVAL_SEASONS]
    rows = [with_model[i] for i in keep]
    raw, cal = raw[keep], cal[keep]
    y1x2 = np.array([[r['homeGoals'] > r['awayGoals'], r['homeGoals'] == r['awayGoals'], r['homeGoals'] < r['awayGoals']] for r in rows], float)
    yov = np.array([r['homeGoals'] + r['awayGoals'] > 2.5 for r in rows], float)
    block_ids = blocks(rows)
    seasons = np.array([r['season'] for r in rows])
    leagues = np.array([r['competition'] for r in rows])
    groups = {'tutte': np.ones(len(rows), bool)}
    groups |= {f'lega/{lg}': leagues == lg for lg in sorted(set(leagues))}
    groups |= {f'stagione/{s}': seasons == s for s in EVAL_SEASONS}
    m1c, moc = market(rows, 'avgClose')
    results = {
        'scope': {'datasetRows': len(all_rows), 'withChronologicalModel': len(with_model), 'evaluated': len(rows),
                  'excluded': {'2022/2023 (nessuna stagione precedente per la calibrazione)': len(with_model) - len(rows),
                               'senza previsione cronologica di A (holdout protetti, quarantena, dopo il 4/4/2026)': len(all_rows) - len(with_model)},
                  'calibration': recipe, 'blocks': int(block_ids.max() + 1)},
        'rawModelLogLoss': {'1X2': float(ll_1x2(raw[:, :3] / raw[:, :3].sum(axis=1, keepdims=True), y1x2).mean()),
                            'over25': float(ll_bin(raw[:, 7], yov).mean())},
        'analysis1': analysis_one(rows, cal, y1x2, yov, block_ids, groups),
        'encompassing': {book: encompassing(rows, cal, y1x2, yov, block_ids, seasons, book) for book in ('avgClose', 'avgOpen', 'b365Close')},
        'reliability': reliability(cal, m1c, moc, y1x2, yov),
        'divergence': {book: divergence(cal, *market(rows, book), y1x2, yov, block_ids) for book in ('avgOpen', 'avgClose')},
        'analysis2': weight_study(rows, cal, y1x2, yov, block_ids, seasons, leagues),
    }
    results['decisions'] = decisions(rows, cal, y1x2, yov, {'w = 0,40 (minimo attuale)': .40, 'w = 0,65 (tipico)': .65,
                                                            'w = 0,85 (massimo pratico)': .85, 'w = 0,20': .20, 'w = 0': 0.0})
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(results, indent=1, ensure_ascii=False) + '\n', encoding='utf-8')
    if args.svg:
        svg_reliability(results['reliability'], args.svg)
    print(json.dumps(results['scope'], ensure_ascii=False))


if __name__ == '__main__':
    main()
