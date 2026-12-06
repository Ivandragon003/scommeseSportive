"""Reproduce the sample rule using only the pinned development files."""

import hashlib
import json
from datetime import datetime
from math import ceil
from pathlib import Path

import numpy as np

from paired_scores import GOAL_KEYS, SHOT_LINES, block, losses, planning_variance, projected_size


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
PROTOCOL = HERE / "protocol.json"
FULL_SEASON_FIXTURES = 2 * 306 + 3 * 380


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def jsonl(path):
    with path.open(encoding="utf-8-sig") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def verify(path, expected):
    if not isinstance(expected, str) or sha256(path) != expected.lower():
        raise ValueError(f"Digest mismatch: {path.name}")


def verify_source(root, relative, digest):
    path = root / relative
    if relative.startswith("backend/src/research/"):
        actual = hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
        if actual != digest:
            raise ValueError(f"Digest mismatch: {path.name}")
    else:
        verify(path, digest)


def verify_development_sources(protocol):
    missing = []
    for path, digest in protocol["sourcePins"].items():
        try:
            verify_source(ROOT, path, digest)
        except FileNotFoundError:
            if not path.startswith(("artifacts/a-followup/", "artifacts/a-scientific-review/")):
                raise
            missing.append(path)
    if missing:
        raise FileNotFoundError("Pinned private inputs missing: " + ", ".join(missing))


def development(protocol):
    verify_development_sources(protocol)
    from scipy.stats import nbinom

    calculations = {}
    for study, spec in protocol["studies"].items():
        rows = jsonl(ROOT / spec["developmentProbabilities"])
        outcome_bundle = load(ROOT / spec["developmentLabels"])
        if study == "goals":
            keys = ("homeWin", "draw", "awayWin", "over05", "under05", "over15", "under15",
                    "over25", "under25", "over35", "under35", "over45", "under45", "btts", "bttsNo")
            indexes = [keys.index(key) for key in GOAL_KEYS]
            outcomes = {r["matchId"]: r for r in outcome_bundle["test"]}
            indicators = np.array([outcomes[row["matchId"]]["observed"] for row in rows])[:, indexes]
            estimate = lambda name: np.array([[r["projected"][name][key] for key in GOAL_KEYS] for r in rows])
            predictions = estimate("platt_pooled_selection")
            references = {"exactPair": estimate("native_isotonic"), "sensitivityRaw": estimate("raw")}
        else:
            rows = [r for r in rows if r["family"] == "shots"]
            outcomes = {r["matchId"]: r for r in outcome_bundle}
            total = np.array([outcomes[r["matchId"]]["homeTotalShots"]
                              + outcomes[r["matchId"]]["awayTotalShots"] for r in rows])
            indicators = total[:, None] > SHOT_LINES
            alpha = load(ROOT / "artifacts/a-followup/shots/exploratory-candidate.json")["distributionParameters"]["globalAlpha"]
            means = np.array([r["a1Means"]["total"] for r in rows])
            predictions = np.clip(nbinom.sf(np.floor(SHOT_LINES), 1 / alpha, 1 / (1 + alpha * means[:, None])),
                                  1e-8, 1 - 1e-8)
            references = {"exactPair": np.array([r["a0Over"] for r in rows])}
        if len({r["matchId"] for r in rows}) != len(rows):
            raise ValueError("Duplicate development fixture")
        for row in rows:
            if datetime.fromisoformat(row["kickoffAt"]) != datetime.fromisoformat(outcomes[row["matchId"]]["kickoffAt"]):
                raise ValueError("Development fixture kickoff mismatch")
        clusters = [block(datetime.fromisoformat(r["kickoffAt"])) for r in rows]
        candidate = losses(predictions, indicators, study)[0].mean(axis=1)
        calculations[study] = {name: planning_variance(candidate - losses(reference, indicators, study)[0].mean(axis=1),
                                                        clusters) for name, reference in references.items()}
    return calculations


def design(protocol):
    priors = development(protocol)
    stat = protocol["statistics"]
    studies = {}
    expected_pairs = FULL_SEASON_FIXTURES * 0.2 * protocol["minimumCoverage"]["pairedFraction"]
    for name, spec in protocol["studies"].items():
        sd = max(item["planningSd"] for item in priors[name].values())
        margin = spec["materialLogLossReduction"]
        scenarios = [{"trueImprovement": ratio * margin, "gapToMargin": (ratio - 1) * margin,
                      "matchesForDetectingNonzeroBenefit": projected_size(sd, ratio * margin, stat),
                      "matchesForDemonstratingMaterialBenefit": (projected_size(sd, (ratio - 1) * margin, stat)
                                                                if ratio > 1 else None)}
                     for ratio in (1, 1.5, 2, 2.5, 3)]
        minimum_pairs = max(500, 100 * ceil(scenarios[2]["matchesForDetectingNonzeroBenefit"] / 100))
        material_pairs = 100 * ceil(scenarios[2]["matchesForDemonstratingMaterialBenefit"] / 100)
        studies[name] = {"materialLogLossReduction": margin, "development": priors[name],
                         "scenarios": scenarios, "minimumPairs": minimum_pairs,
                         "fullLeagueSeasonsAtExpectedPairRate": ceil(minimum_pairs / expected_pairs),
                         "pairsFor80PercentPowerBeyondMarginAtDoubleMargin": material_pairs,
                         "fullLeagueSeasonsFor80PercentPowerBeyondMargin": ceil(material_pairs / expected_pairs)}
    return {"schema": "model-a-prospective-power-v1", "protocolSha256": sha256(PROTOCOL),
            "status": "development_variance_only_no_future_outcomes", "fullSeasonFiveLeagueFixtures": FULL_SEASON_FIXTURES,
            "expectedPairsPerFullFiveLeagueSeason": expected_pairs, "studies": studies}


if __name__ == "__main__":
    print(json.dumps(design(load(PROTOCOL)), indent=2, allow_nan=False))
