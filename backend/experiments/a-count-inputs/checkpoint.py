"""Reproduce the A1 monthly all-history expectation from frozen weighted sums."""
import hashlib
import json
import math
import sys

import numpy as np
import pandas as pd

from fit import FIELDS, decay_weights, family_training, prepare_history, sha, training_provenance


def team_key(team):
    return hashlib.sha256(f'a1-checkpoint-team-v1:{team}'.encode()).hexdigest()


def aggregate(train, fields, half_life, at):
    weights = decay_weights(train.kickoff, at, half_life)
    values = train[list(fields)].to_numpy(float)
    weighted = values * weights[:, None]
    totals = values.sum(axis=1)
    home, away = train.homeTeamId.to_numpy(), train.awayTeamId.to_numpy()
    teams = {}
    for team in sorted(set(home) | set(away)):
        mask = (home == team) | (away == team)
        teams[team_key(team)] = [int(mask.sum()), float(weights[mask].sum()), float((totals[mask] * weights[mask]).sum())]
    return {
        **training_provenance(train, fields),
        'weight': float(weights.sum()), 'weightedHome': float(weighted[:, 0].sum()), 'weightedAway': float(weighted[:, 1].sum()),
        'teams': teams,
    }


def build(payload):
    history = prepare_history(payload['history'])
    at = pd.Timestamp(payload['anchorAt'])
    if (history.kickoff >= at).any() or (history.available > at).any():
        raise ValueError('archive_not_available_at_checkpoint')
    config = payload['configuration']['meanConfigurations']
    return {
        league: {
            family: aggregate(family_training(rows, fields), fields, config[family][0], at)
            for family, fields in FIELDS.items()
        }
        for league, rows in history.groupby('competition', sort=True)
    }


def combine(base, extension, multiplier):
    def lineage(key):
        return sha({'schema': 'a1-ordered-checkpoint-extension-v1',
                    'base': base[key], 'extension': extension[key] if extension else sha([])})

    teams = {key: [n, weight * multiplier, weighted * multiplier] for key, (n, weight, weighted) in base['teams'].items()}
    if extension:
        for key, (n, weight, weighted) in extension['teams'].items():
            earlier = teams.get(key, (0, 0, 0))
            teams[key] = [earlier[0] + n, earlier[1] + weight, earlier[2] + weighted]
    available = base['trainingAvailableThrough']
    if extension and extension['trainingAvailableThrough']:
        available = max(available, extension['trainingAvailableThrough'])
    return {
        **{key: base[key] * multiplier + (extension[key] if extension else 0)
           for key in ('weight', 'weightedHome', 'weightedAway')},
        'nLeague': base['nLeague'] + (extension['nLeague'] if extension else 0),
        'trainingIdsSha256': lineage('trainingIdsSha256'),
        'trainingPrefixSha256': lineage('trainingPrefixSha256'),
        'trainingAvailableThrough': available,
        'teams': teams,
    }


def fit_checkpoint(payload):
    checkpoint = payload['checkpoint']
    anchor = pd.Timestamp(checkpoint['anchorAt'])
    configuration = payload['configuration']
    history = prepare_history(payload['history']) if payload['history'] else None
    if history is not None and (history.kickoff <= anchor).any():
        raise ValueError('extension_overlaps_checkpoint')
    fitted, results = {}, []
    for target in payload['targets']:
        league, cutoff = target['competition'], pd.Timestamp(target['fitCutoffAt'])
        if cutoff < anchor:
            results.append({'reason': 'monthly_cutoff_precedes_archive_checkpoint'})
            continue
        key = (league, cutoff)
        if key not in fitted:
            fitted[key] = {}
            for family, fields in FIELDS.items():
                half_life, shrink = configuration['meanConfigurations'][family]
                multiplier = math.exp(-math.log(2) * (cutoff - anchor).total_seconds() / 86400 / half_life)
                extension = (aggregate(family_training(history[(history.competition == league) & (history.kickoff < cutoff)
                             & (history.available < cutoff)], fields), fields, half_life, cutoff) if history is not None else None)
                fitted[key][family] = combine(checkpoint['leagues'][league][family], extension, multiplier), shrink
        means = {}
        for family, (state, shrink) in fitted[key].items():
            if not (state['weight'] > 0) or state['nLeague'] < configuration['minimumCompleteLeagueMatches']:
                continue
            home = state['teams'].get(team_key(target['homeTeamId']), (0, 0, 0))
            away = state['teams'].get(team_key(target['awayTeamId']), (0, 0, 0))
            if min(home[0], away[0]) < configuration['minimumPriorTeamMatches']:
                continue
            base = np.array([state['weightedHome'], state['weightedAway']]) / state['weight']
            base = base.clip(.001)
            base_total = float(base.sum())
            total = .5 * sum((weighted + shrink * base_total) / (weight + shrink) for _, weight, weighted in (home, away))
            h, a = map(float, total * base / base_total)
            means[family] = {
                **{k: state[k] for k in ('nLeague', 'trainingIdsSha256', 'trainingPrefixSha256', 'trainingAvailableThrough')},
                'home': h, 'away': a, 'total': h + a, 'nHome': home[0], 'nAway': away[0],
                'fitHash': sha({'schema': 'a1-sufficient-statistics-fit-v1', 'checkpoint': checkpoint['contentSha256'],
                                'cutoff': str(cutoff), 'league': league, 'family': family,
                                'trainingPrefixSha256': state['trainingPrefixSha256'], 'configuration': configuration}),
            }
        results.append({'means': means} if len(means) == len(FIELDS) else {'reason': 'insufficient_family_training_support'})
    return results


if __name__ == '__main__':
    payload = json.load(sys.stdin)
    result = build(payload) if sys.argv[1:] == ['build'] else fit_checkpoint(payload)
    json.dump(result, sys.stdout, allow_nan=False, separators=(',', ':'))
