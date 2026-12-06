"""Evaluate one independently registered, closed A development follow-up."""

import argparse
import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from admission import POWER, must, read_evidence, read_outcomes, utc
from blend_diagnostics import diagnostics
from design import PROTOCOL, load, sha256
from paired_scores import (
    GOAL_KEYS, SHOT_KEYS, block, cluster_intervals, labels, losses, reliability,
)


KEYS = {"goals": GOAL_KEYS, "shots": SHOT_KEYS}
NAMES = {"goals": ("1X2", *GOAL_KEYS[3:]), "shots": SHOT_KEYS}
COMPLEMENTS = {"goals": (("btts", "bttsNo"), *((f"over{n}", f"under{n}") for n in (5, 15, 25, 35, 45))),
               "shots": tuple((f"shotsOver{n}", f"shotsUnder{n}") for n in (155, 205, 255))}


def split(window, rows, key):
    if key == "competition":
        ids = sorted({entry["competition"] for entry in window["cohorts"]})
    else:
        ids = sorted({entry["season"] for entry in window["cohorts"]})
    return {entry: np.array([row[key] == entry for row in rows]) for entry in ids}


def coverage(window, census, match_ids, minimum, minimum_pairs):
    pairs = [census[match_id] for match_id in match_ids]
    blocks = Counter(block(utc(row["kickoffAt"])) for row in pairs)
    denominator = Counter((row["competition"], row["season"]) for row in census.values())
    counts = Counter((row["competition"], row["season"]) for row in pairs)
    league_counts = Counter(row["competition"] for row in pairs)
    reasons = []
    cells = {}
    for cell in ((row["competition"], row["season"]) for row in window["cohorts"]):
        size = denominator[cell]
        fraction = counts[cell] / size if size else 0
        cells["/".join(cell)] = {"eligible": size, "paired": counts[cell], "fraction": fraction}
        if fraction < minimum["pairedFractionPerLeagueSeason"] or counts[cell] < minimum["matchPairsPerLeagueSeason"]:
            reasons.append("undercovered_league_season/" + "/".join(cell))
    for league in {entry["competition"] for entry in window["cohorts"]}:
        if league_counts[league] < minimum["matchPairsPerLeague"]:
            reasons.append("too_few_pairs_in_league/" + league)
    fraction = len(pairs) / len(census) if census else 0
    largest = max(blocks.values(), default=0) / len(pairs) if pairs else 0
    if len(pairs) < minimum_pairs:
        reasons.append("minimum_match_pairs")
    if fraction < minimum["pairedFraction"]:
        reasons.append("minimum_paired_fraction")
    if len(blocks) < minimum["utcFortnightBlocks"] or largest > minimum["largestBlockFraction"]:
        reasons.append("calendar_block_coverage")
    return {"eligible": len(census), "paired": len(pairs), "fraction": fraction, "calendarBlocks": len(blocks),
            "largestBlockFraction": largest, "byLeagueSeason": cells, "reasons": sorted(reasons)}


def probability_vector(result, study):
    keys, complements = KEYS[study], COMPLEMENTS[study]
    needed = set(keys) | {name for pair in complements for name in pair}
    tol = 1e-8
    must(all(type(result[key]) in (int, float) and 0 <= result[key] <= 1 for key in needed),
         "Out-of-range or missing probability")
    must(all(abs(result[a] + result[b] - 1) <= tol for a, b in complements),
         "Probability complements are inconsistent")
    totals = [result[a] for a, _ in complements if a != "btts"]
    must(all(b <= a + tol for a, b in zip(totals, totals[1:])), "Nonmonotonic over thresholds")
    must(study != "goals" or abs(sum(result[key] for key in keys[:3]) - 1) <= tol, "Incoherent 1X2 simplex")
    return [result[key] for key in keys]


def class_coverage(outcomes, study, masks, minimum):
    support, reasons = {}, []
    for name, mask in masks.items():
        events = outcomes[mask].sum(axis=0)
        non_events = mask.sum() - events
        key = {"league": "eventAndNonEventPerLeaguePerHead", "season": "eventAndNonEventPerSeasonPerHead"}.get(
            name.partition("/")[0], "eventAndNonEventPerHead")
        support[name] = {head: {"events": int(a), "nonEvents": int(b)}
                         for head, a, b in zip(KEYS[study], events, non_events, strict=True)}
        if np.any(np.minimum(events, non_events) < minimum[key]):
            reasons.append("event_support/" + name)
    return support, reasons


def errors(arms, outcomes, clusters, stat):
    rows = []
    matched_blocks = []
    for arm, outcome, cluster in zip(arms, outcomes, clusters, strict=True):
        means = arm.get("means") or {}
        pair = [means.get(key) for key in ("raw", "nb")]
        if any(value is None for value in pair):
            continue
        must(all(type(mean) in (float, int) and np.isfinite(mean) and mean >= 0 for mean in pair), "Invalid shots mean")
        rows.append(np.subtract(pair, outcome["homeShots"] + outcome["awayShots"]))
        matched_blocks.append(cluster)
    if not rows:
        return {"pairs": 0, "eligible": len(arms), "availability": "point_expectations_missing"}
    residuals = np.asarray(rows)
    absolute, squares = np.abs(residuals), np.square(residuals)
    means = np.column_stack((absolute[:, 1] - absolute[:, 0], squares))
    mae_ci, rmse_ci = cluster_intervals(means, matched_blocks, stat,
                                         lambda sample: np.column_stack((sample[:, 0],
                                                                        np.sqrt(sample[:, 2]) - np.sqrt(sample[:, 1]))))
    mae, rmse = absolute.mean(axis=0), np.sqrt(squares.mean(axis=0))
    return {"pairs": len(rows), "eligible": len(arms), "availability": "paired",
            "mae": {"reference": float(mae[0]), "candidate": float(mae[1]), "delta": float(mae[1] - mae[0]),
                    "descriptiveCi": mae_ci},
            "rmse": {"reference": float(rmse[0]), "candidate": float(rmse[1]), "delta": float(rmse[1] - rmse[0]),
                     "descriptiveCi": rmse_ci}}


def score(study, spec, arms, outcomes, rows, window, protocol):
    stats, guard = protocol["statistics"], protocol["stability"]
    observed = np.asarray([labels(study, outcome) for outcome in outcomes])
    clusters = np.array([block(utc(row["kickoffAt"])) for row in rows])
    masks = {"all": np.ones(len(rows), dtype=bool)}
    for key, prefix in (("competition", "league"), ("season", "season")):
        masks.update({f"{prefix}/{name}": mask for name, mask in split(window, rows, key).items()})
    masks.update({f"league-season/{cell['competition']}/{cell['season']}": np.array([
        row["competition"] == cell["competition"] and row["season"] == cell["season"] for row in rows])
        for cell in window["cohorts"]})
    support, insufficient = class_coverage(observed, study, {key: mask for key, mask in masks.items()
                                            if not key.startswith("league-season/")}, protocol["minimumCoverage"])
    if insufficient:
        return {"status": "inconclusive_sample_support", "eventSupport": support, "reasons": insufficient}
    candidate, reference, diagnostic = (np.array([probability_vector(r["probabilities"][spec[name]], study)
                                                  for r in arms]) for name in ("candidate", "reference", "diagnostic"))
    c_log, c_brier = losses(candidate, observed, study)
    r_log, r_brier = losses(reference, observed, study)
    d_log, d_brier = losses(diagnostic, observed, study)
    delta = (c_log - r_log).mean(axis=1)
    intervals = cluster_intervals(np.column_stack((delta, (c_brier - r_brier).mean(axis=1), c_log - r_log)),
                                  clusters, stats)
    ci, brier_ci, *market_cis = intervals
    by_slice = {}
    for name, mask in masks.items():
        by_slice[name] = {"pairs": int(mask.sum()), "logLossDelta": float(delta[mask].mean()),
                          "brierDelta": float((c_brier[mask] - r_brier[mask]).mean()),
                          "markets": {key: {"logLossDelta": float((c_log[mask, i] - r_log[mask, i]).mean()),
                                            "brierDelta": float((c_brier[mask, i] - r_brier[mask, i]).mean())}
                                      for i, key in enumerate(NAMES[study])}}
    league = [v["logLossDelta"] for k, v in by_slice.items() if k.startswith("league/")]
    seasons = [v["logLossDelta"] for k, v in by_slice.items() if k.startswith("season/")]
    bias = (candidate - observed).mean(axis=0)
    ref_bias = (reference - observed).mean(axis=0)
    average_brier_delta = float((c_brier - r_brier).mean())
    conditions = {
        "minimumFavorableLeagues": sum(value < 0 for value in league) >= guard["minimumFavorableLeagues"],
        "maximumLeagueDeterioration": max(league) <= guard["worstAllowedLeagueLogLossDelta"],
        "allSeasonsFavorable": max(seasons) < 0,
        "maximumHeadDeterioration": bool(np.max((c_log - r_log).mean(axis=0)) <= guard["worstAllowedHeadLogLossDelta"]),
        "macroBrier": average_brier_delta <= guard["worstAllowedMacroBrierDelta"],
        "absoluteBias": bool(np.max(np.abs(bias)) <= guard["maximumAbsoluteBias"]),
        "absoluteBiasDeterioration": bool(np.max(np.abs(bias) - np.abs(ref_bias)) <= guard["maximumAbsoluteBiasDeterioration"]),
    }
    passes_margin = ci[1] < -spec["materialLogLossReduction"]
    status = "material_probability_improvement_supported" if passes_margin and all(conditions.values()) else "no_promotion"
    return {"status": status, "matches": len(rows), "eventSupport": support,
            "meaningfulReduction": spec["materialLogLossReduction"], "statisticallyDetectableBenefit": ci[1] < 0,
            "materialBenefitBeyondMargin": passes_margin, "guardrails": conditions,
            "logLossMacro": {"candidate": float(c_log.mean()), "reference": float(r_log.mean()),
                             "raw": float(d_log.mean()), "deltaVsRaw": float((c_log - d_log).mean()),
                             "delta": float(delta.mean()), "familywiseAdjustedCi": ci},
            "brierMacro": {"candidate": float(c_brier.mean()), "reference": float(r_brier.mean()),
                           "raw": float(d_brier.mean()), "delta": average_brier_delta, "descriptiveCi": brier_ci},
            "markets": {key: {"logLossDelta": float((c_log[:, i] - r_log[:, i]).mean()),
                              "brierDelta": float((c_brier[:, i] - r_brier[:, i]).mean()),
                              "descriptiveLogLossCi": market_cis[i]} for i, key in enumerate(NAMES[study])},
            "slices": by_slice,
            "calibration": {key: {"candidate": reliability(candidate[:, i], observed[:, i]),
                                  "reference": reliability(reference[:, i], observed[:, i]),
                                  "raw": reliability(diagnostic[:, i], observed[:, i])}
                            for i, key in enumerate(KEYS[study])},
            "blendDiagnostics": diagnostics(study, arms, observed, spec),
            **({"shotMeans": errors(arms, outcomes, clusters, stats)} if study == "shots" else {})}


def evaluate(args):
    protocol, power, window, census, skipped, predictions, abstentions, outcome_ref, deadline = read_evidence(
        args.window, args.window_sha256, args.release, args.closure, args.closure_sha256, datetime.now(timezone.utc))
    minimum = protocol["minimumCoverage"]
    targets = {study: entry["minimumPairs"] for study, entry in power["studies"].items()}
    report = {"schema": "model-a-prospective-evaluation-v1", "scientificCohort": "externally_attested",
              "protocolSha256": sha256(PROTOCOL), "windowSha256": sha256(args.window),
              "closureSha256": sha256(args.closure), "releaseManifestSha256": sha256(args.release),
              "excluded": skipped, "census": dict(Counter(row["status"] for row in census.values())),
              "evaluatedForActivation": False, "studies": {}}
    candidates = {}
    for study, spec in protocol["studies"].items():
        pre = coverage(window, census, predictions[study], minimum, targets[study])
        entry = {"preSettlementCoverage": pre, "forecastAbstentions": dict(abstentions[study])}
        report["studies"][study] = entry
        if pre["reasons"]:
            entry["status"] = "inconclusive_forecast_coverage"
        else:
            candidates[study] = spec
    if not candidates:
        return report
    outcomes = read_outcomes(args.closure.parent, outcome_ref, census, deadline)
    for study, spec in candidates.items():
        ids = sorted((match_id for match_id in predictions[study] if outcomes.get(match_id, {}).get("status") == "confirmed"
                      and (study != "shots" or all(outcomes[match_id].get(key) is not None
                                                   for key in ("homeShots", "awayShots")))),
                     key=lambda match_id: (utc(census[match_id]["kickoffAt"]), match_id))
        post = coverage(window, census, ids, minimum, targets[study])
        entry = report["studies"][study]
        entry["postSettlementCoverage"] = post
        entry["settlementStatusAmongPredictions"] = dict(Counter(
            outcomes.get(match_id, {}).get("status", "missing") for match_id in predictions[study]))
        if post["reasons"]:
            entry["status"] = "inconclusive_outcome_coverage"
        else:
            entry.update(score(study, spec, [predictions[study][match_id] for match_id in ids],
                               [outcomes[match_id] for match_id in ids], [census[match_id] for match_id in ids],
                               window, protocol))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--window", type=Path)
    parser.add_argument("--window-sha256")
    parser.add_argument("--release", type=Path)
    parser.add_argument("--closure", type=Path)
    parser.add_argument("--closure-sha256")
    args = parser.parse_args()
    values = vars(args)
    if not any(values.values()):
        saved = load(POWER)
        if saved["protocolSha256"] != sha256(PROTOCOL):
            parser.exit(2, "Evaluation blocked: Power record does not bind the frozen design\n")
        report = {"status": "design_frozen_unopened", "protocolSha256": sha256(PROTOCOL),
                  "powerSha256": sha256(POWER), "thresholds": saved["studies"], "scores": None}
    else:
        try:
            must(all(values.values()), "Window, release, closure and independent digest anchors are all required")
            report = evaluate(args)
        except (ValueError, KeyError, TypeError, OSError) as exc:
            parser.exit(2, f"Evaluation blocked: {exc}\n")
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
