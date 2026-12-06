"""Separate complete-case diagnostics on authentic matched prices."""

from collections import defaultdict
from datetime import timedelta

import numpy as np

from admission import utc
from paired_scores import EPSILON, GOAL_KEYS, SHOT_KEYS


HEADS = {"goals": GOAL_KEYS, "shots": SHOT_KEYS}


def valid(row, pre, forecast_at):
    quote = row["quote"]
    updated, captured = utc(quote["updatedAt"]), utc(quote["capturedAt"])
    weight, market = row["modelWeight"], row["marketProbabilityNoVig"]
    probabilities = row["probabilities"]
    native = row.get("nativeSelectionProbabilities")
    if not (quote["source"] == "odds_api" and quote["timestampEvidence"] == "provider_update"
            and quote["priceType"] == "prematch" and quote.get("usedSyntheticOdds") is not True
            and quote["selection"] == row["selection"]
            and row["bookmaker"] == quote["bookmaker"] and row["bookmaker"] and quote["odds"] > 1
            and updated <= captured <= forecast_at and forecast_at - updated <= timedelta(minutes=5)
            and np.isfinite(quote["odds"]) and isinstance(native, dict) and set(probabilities) == set(native) == set(pre)
            and .4 <= weight <= .84 and 0 < market < 1):
        return False
    for arm, p in pre.items():
        expected = np.clip(weight * p + (1 - weight) * market, .001, .999)
        if not (0 < probabilities[arm] < 1 and abs(expected - native[arm]) <= .000000500001):
            return False
    return True


def attested_rows(study, prediction, evidence):
    """Release already verifies same-book companions and native inference trace."""
    boards = set(evidence.get("postBlendBoardIds", ())) if evidence.get("postBlendAuditRef") else set()
    before = prediction[study]["probabilities"]
    eligible = defaultdict(list)
    forecast_at = utc(prediction["forecastAt"])
    for row in prediction.get("postBlend", ()):
        if row.get("status") != "predicted" or row.get("boardId") not in boards or row.get("selection") not in HEADS[study]:
            continue
        head = row["selection"]
        pre = {arm: vector[head] for arm, vector in before.items()}
        if valid(row, pre, forecast_at):
            eligible[head].append(row)
    # Latest provider update, then latest capture, then fixed bytewise IDs. No EV or outcome enters.
    chosen = {head: min(rows, key=lambda row: (-utc(row["quote"]["updatedAt"]).timestamp(),
                                               -utc(row["quote"]["capturedAt"]).timestamp(),
                                               row["bookmaker"], row["boardId"], row["rowId"]))
              for head, rows in eligible.items()}
    return {head: {"reconciled": row["probabilities"], "nativeSelection": row["nativeSelectionProbabilities"]}
            for head, row in chosen.items()}


def diagnostics(study, arms, outcomes, spec):
    result = {}
    for index, head in enumerate(HEADS[study]):
        samples = [(arm, out[index]) for arm, out in zip(arms, outcomes, strict=True) if head in arm.get("postBlend", {})]
        if not samples:
            result[head] = {"pairs": 0, "eligibleSportingPairs": len(arms)}
            continue
        observed = np.array([label for _, label in samples])
        stages = {}
        for stage, post_key in (("preBlend", None), ("postBlend", "reconciled"),
                                ("postBlendNativeSelection", "nativeSelection")):
            variants = {}
            for side in ("candidate", "reference", "diagnostic"):
                name = spec[side]
                p = np.array([(arm["postBlend"][head][post_key][name] if post_key else arm["probabilities"][name][head])
                              for arm, _ in samples])
                actual_p = np.where(observed, p, 1 - p)
                variants[name] = {"logLoss": float(-np.log(np.clip(actual_p, EPSILON, 1)).mean()),
                                  "brier": float(np.square(p - observed).mean()), "bias": float((p - observed).mean())}
            stages[stage] = variants
        result[head] = {"pairs": len(samples), "eligibleSportingPairs": len(arms), "observedEvents": int(observed.sum()),
                        **stages}
    return {"role": "descriptive_matched_binary_heads_only", "markets": result}
