"""Paired scoring and resampling for the two fixed sporting hypotheses."""

from datetime import datetime
from math import ceil, sqrt
from statistics import NormalDist

import numpy as np


GOAL_KEYS = ("homeWin", "draw", "awayWin", "over15", "over25", "over35", "over45", "btts")
GOAL_LINES = (1.5, 2.5, 3.5, 4.5)
SHOT_KEYS = ("shotsOver155", "shotsOver205", "shotsOver255")
SHOT_LINES = (15.5, 20.5, 25.5)
LEAGUES = ("Bundesliga", "La Liga", "Ligue 1", "Premier League", "Serie A")
BLOCK_EPOCH = datetime.fromisoformat("1970-01-05T00:00:00+00:00")
EPSILON = 1e-8


def block(kickoff):
    return (kickoff - BLOCK_EPOCH).days // 14


def labels(study, outcome):
    home, away = outcome["homeGoals"], outcome["awayGoals"]
    if study == "goals":
        return [home > away, home == away, home < away,
                *(home + away > line for line in GOAL_LINES), home > 0 and away > 0]
    return [outcome["homeShots"] + outcome["awayShots"] > line for line in SHOT_LINES]


def losses(probabilities, outcomes, study):
    p = np.clip(probabilities, EPSILON, 1 - EPSILON)
    logloss = -np.where(outcomes, np.log(p), np.log1p(-p))
    brier = np.square(probabilities - outcomes)
    if study == "goals":
        categorical = -(outcomes[:, :3] * np.log(np.clip(probabilities[:, :3], EPSILON, 1))).sum(axis=1)
        logloss = np.column_stack((categorical, logloss[:, 3:]))
        brier = np.column_stack((brier[:, :3].sum(axis=1), brier[:, 3:]))
    return logloss, brier


def block_summaries(values, clusters):
    _, indexes = np.unique(clusters, return_inverse=True)
    counts = np.bincount(indexes)
    totals = np.column_stack([np.bincount(indexes, weights=column) for column in values.T])
    return counts, totals


def cluster_intervals(values, clusters, stat, transform=lambda means: means):
    counts, totals = block_summaries(values, clusters)
    width = transform(totals[:1]).shape[1]
    if len(counts) < stat["minimumBlocksForInterval"]:
        return [None] * width
    rng = np.random.default_rng(stat["seed"])
    size = stat["bootstrapReplicates"]
    draws = np.empty((size, width))
    for offset in range(0, size, 256):
        indexes = rng.integers(len(counts), size=(min(256, size - offset), len(counts)))
        draws[offset:offset + len(indexes)] = transform(totals[indexes].sum(axis=1) / counts[indexes].sum(axis=1)[:, None])
    tail = stat["familywiseAlpha"] / (2 * stat["primaryTests"])  # Bonferroni two-sided
    bounds = np.quantile(draws, (tail, 1 - tail), axis=0).T.tolist()
    return bounds


def planning_variance(delta, clusters):
    counts, sums = block_summaries(np.asarray(delta)[:, None], clusters)
    residuals = sums[:, 0] - counts * np.mean(delta)
    # Unequal clusters enter through summed centered contributions to the match-weighted mean.
    adjusted = len(counts) / (len(counts) - 1) * float(np.square(residuals).sum()) / len(delta)
    independent = float(np.var(delta, ddof=1))
    return {"matches": len(delta), "blocks": len(counts), "matchSd": sqrt(independent),
            "blockAdjustedSd": sqrt(adjusted), "planningSd": sqrt(max(independent, adjusted))}


def projected_size(planning_sd, gap, stat):
    normal = NormalDist()
    critical = normal.inv_cdf(1 - stat["familywiseAlpha"] / (2 * stat["primaryTests"]))
    power = normal.inv_cdf(stat["targetPower"])
    inflated_sd = planning_sd * stat["planningSdMultiplier"]
    return ceil(((critical + power) * inflated_sd / gap) ** 2)


def reliability(predictions, observed):
    indexes = np.minimum((predictions * 10).astype(int), 9)
    bins = []
    for index in range(10):
        mask = indexes == index
        bins.append({"from": index / 10, "to": (index + 1) / 10, "n": int(mask.sum()),
                     "predicted": float(predictions[mask].mean()) if mask.any() else None,
                     "observed": float(observed[mask].mean()) if mask.any() else None})
    return {"bias": float((predictions - observed).mean()), "bins": bins}
