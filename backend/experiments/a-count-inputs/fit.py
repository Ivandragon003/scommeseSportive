"""Fit the frozen A1 monthly all-history mean on admitted shots counts."""
import hashlib
import json
import math
import sys

import numpy as np
import pandas as pd


FIELDS = {
    'shots': ('homeTotalShots', 'awayTotalShots'),
    'shots_on_target': ('homeShotsOnTarget', 'awayShotsOnTarget'),
}


def sha(value):
    payload = json.dumps(value, sort_keys=True, separators=(',', ':'), default=str, allow_nan=False)
    return hashlib.sha256(payload.encode()).hexdigest()


def iso(timestamp):
    return timestamp.isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def decay_weights(kickoffs, cutoff, half_life):
    return np.exp(-math.log(2) * (cutoff - kickoffs).dt.total_seconds().to_numpy() / 86400 / half_life)


def prepare_history(history):
    frame = pd.DataFrame(history)
    frame['kickoff'] = pd.to_datetime(frame.kickoffAt, utc=True, format='ISO8601')
    frame['available'] = pd.to_datetime(frame.resultAvailableAt, utc=True, format='ISO8601')
    frame['available'] = pd.concat([frame.available, frame.kickoff + pd.Timedelta(hours=2)], axis=1).max(axis=1)
    return frame.sort_values(['kickoff', 'matchId']).reset_index(drop=True)


def family_training(prefix, fields):
    values = prefix[list(fields)].apply(pd.to_numeric, errors='coerce')
    train = prefix[(values.ge(0) & values.mod(1).eq(0)).all(axis=1)].copy()
    train[list(fields)] = values.loc[train.index]
    return train


def training_provenance(train, field_names):
    columns = train[['matchId', 'homeTeamId', 'awayTeamId', 'kickoffAt', 'resultAvailableAt',
                     'availabilityEvidence', 'sourceEvidenceSha256', *field_names]].astype({name: 'int64' for name in field_names})
    provenance = columns.astype(object).where(columns.notna(), None).to_dict('records')
    return {
        'nLeague': len(train), 'trainingAvailableThrough': iso(train.available.max()) if len(train) else None,
        'trainingIdsSha256': sha(train.matchId.tolist()), 'trainingPrefixSha256': sha(provenance),
    }


def fit_family(train, field_names, family, half_life, shrink, cutoff):
    # Keep the original operation order and fit-hash payload of the frozen
    # count estimator. The additional four venue terms are part of that hash.
    y = train[list(field_names)].to_numpy(float)
    weight = decay_weights(train.kickoff, cutoff, half_life)
    h, a = train.homeTeamId.to_numpy(), train.awayTeamId.to_numpy()
    base = np.average(y, axis=0, weights=weight).clip(.001)
    base_total = float(base.sum())
    stats, counts = {}, {}
    for team in sorted(set(h) | set(a)):
        home, away = h == team, a == team
        involved = home | away
        counts[team] = int(involved.sum())
        total = np.average(y.sum(axis=1)[involved], weights=weight[involved])
        total_n = weight[involved].sum()
        total = (total_n * total + shrink * base_total) / (total_n + shrink)
        values = []
        for mask, col, prior in [(home, 0, base[0]), (home, 1, base[1]),
                                 (away, 1, base[1]), (away, 0, base[0])]:
            effective = weight[mask].sum()
            values.append(float((np.sum(weight[mask] * y[mask, col]) + shrink * prior) / (effective + shrink)))
        stats[team] = [total, *values]
    ids = train.matchId.tolist()
    fit_hash = sha({'model': 'A1', 'family': family, 'stats': stats, 'ids': ids, 'cutoff': str(cutoff)})
    return base, base_total, stats, counts, {**training_provenance(train, field_names), 'fitHash': fit_hash}


def fit(payload):
    config = payload['configuration']
    if not payload['history']:
        return [{'reason': 'admitted_history_empty'} for _ in payload['targets']]
    frame = prepare_history(payload['history'])
    monthly = {}
    output = []
    for target in payload['targets']:
        competition, cutoff = target['competition'], pd.Timestamp(target['fitCutoffAt'])
        key = (competition, cutoff)
        if key not in monthly:
            prefix = frame[(frame.competition == competition) & (frame.kickoff < cutoff) & (frame.available < cutoff)]
            fitted = {}
            for family, fields in FIELDS.items():
                train = family_training(prefix, fields)
                if len(train) >= config['minimumCompleteLeagueMatches']:
                    fitted[family] = fit_family(train, fields, family, *config['meanConfigurations'][family], cutoff)
            monthly[key] = fitted
        means = {}
        for family, (base, base_total, stats, counts, provenance) in monthly[key].items():
            home, away = target['homeTeamId'], target['awayTeamId']
            n_home, n_away = counts.get(home, 0), counts.get(away, 0)
            if min(n_home, n_away) < config['minimumPriorTeamMatches']:
                continue
            total = .5 * (stats[home][0] + stats[away][0])
            h, a = map(float, total * base / base_total)
            means[family] = {**provenance, 'home': h, 'away': a, 'total': h + a, 'nHome': n_home, 'nAway': n_away}
        output.append({'means': means} if len(means) == len(FIELDS) else {'reason': 'insufficient_family_training_support'})
    return output


if __name__ == '__main__':
    json.dump(fit(json.load(sys.stdin)), sys.stdout, allow_nan=False, separators=(',', ':'))
