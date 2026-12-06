import json
import tempfile
import unittest
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from admission import METHOD_SOURCES, POWER, frozen_exclusions, future_test, observed_census, paired_candidates, referenced_file
from blend_diagnostics import attested_rows, diagnostics
from design import PROTOCOL, ROOT, design, load, sha256
from evaluate import coverage, evaluate, probability_vector, score
from paired_scores import LEAGUES, SHOT_KEYS, losses


PROTOCOL_DATA = load(PROTOCOL)
COMPETITION = LEAGUES[0]
START = datetime(2027, 7, 1, tzinfo=timezone.utc)
FUTURE_ID = next(f"understat_{n}" for n in range(9000000, 9001000) if future_test(f"understat_{n}"))
OTHER_ID = next(f"understat_{n}" for n in range(9000000, 9001000) if not future_test(f"understat_{n}"))
QUALITY_ID = next(f"understat_{n}" for n in range(9001001, 9002000) if future_test(f"understat_{n}"))
DIGEST = "a" * 64
QUALITY_PATH = "artifacts/a-scientific-review/data/admission-policy.json"


def write(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")
    return {"path": path.name, "sha256": sha256(path)}


def shot_vector(over):
    return {key: value for k, p in zip(SHOT_KEYS, over, strict=True)
            for key, value in ((k, p), (k.replace("Over", "Under"), 1 - p))}


def fixture(match_id=FUTURE_ID, status="missing_forecast"):
    return {"matchId": match_id, "kickoffAt": (START + timedelta(days=42)).isoformat(), "status": status,
            "competition": COMPETITION, "season": "2027/2028", "inputId": "synthetic/input",
            "inputHash": DIGEST, "packetHash": DIGEST}


def window(release=DIGEST):
    return {"schema": "model-a-prospective-window-v1", "protocolSha256": sha256(PROTOCOL), "powerSha256": sha256(POWER),
            "releaseManifestSha256": release, "authorizationRef": "synthetic", "registrationRef": "synthetic",
            "cohortIsolationRef": "synthetic", "frozenAt": (START - timedelta(days=6)).isoformat(),
            "witnessedAt": (START - timedelta(days=3)).isoformat(), "startsAt": START.isoformat(),
            "endsBefore": "2029-07-01T00:00:00Z", "resultSource": "understat", "partition": "prospective-residual-v1",
            "methodSourcesSha256": {name: sha256(PROTOCOL.parent / name) for name in METHOD_SOURCES},
            "cohorts": [{"competition": league, "season": season} for league in LEAGUES for season in ("2027/2028", "2028/2029")],
            "requiredInputs": PROTOCOL_DATA["minimumInputEvidence"]}


def release():
    return {"schema": "a-offline-variant-release-v1", "eligibility": "technical_only", "competitions": LEAGUES,
            "frozenRecipeSha256": {study: spec["candidateRecipeSha256"] for study, spec in PROTOCOL_DATA["studies"].items()},
            "sourceFilesSha256": {key: PROTOCOL_DATA["sourcePins"][f"artifacts/a-followup/{path}"] for key, path in
                                  {"goalRecipe": "calibration/shadow-config.json", "nativeSamples": "calibration/native-samples.json",
                                   "shotRecipe": "shots/exploratory-candidate.json", "shotControl": "shots/frozen-a0-calibration.json"}.items()},
            "correctedAppIdentities": [{"codeHash": DIGEST, "configHash": DIGEST}]}


@contextmanager
def isolated_admission_policy():
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        for name in PROTOCOL_DATA["sourcePins"]:
            if name.startswith("backend/src/research/"):
                destination = root / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes((ROOT / name).read_bytes())
        quality = root / QUALITY_PATH
        quality.parent.mkdir(parents=True)
        pin = write(quality, {"archive_cutoff": "2026-11-08T18:27:07.934889+00:00",
                              "exclusions_by_reason": {"synthetic": [QUALITY_ID]}})["sha256"]
        pins = PROTOCOL_DATA["sourcePins"] | {QUALITY_PATH: pin}
        with patch("admission.frozen_exclusions", side_effect=lambda policy: frozen_exclusions(
                policy | {"sourcePins": pins}, root)):
            yield quality


class ProtocolTests(unittest.TestCase):
    def test_pinned_design_reproduces_both_power_targets(self):
        try:
            actual = design(PROTOCOL_DATA)
        except FileNotFoundError as error:
            if not str(error).startswith("Pinned private inputs missing:"):
                raise
            self.skipTest("Pinned private inputs are unavailable in this checkout")
        expected = load(POWER)
        self.assertEqual(actual["protocolSha256"], expected["protocolSha256"])
        for study, spec in actual["studies"].items():
            saved = expected["studies"][study]
            self.assertEqual(spec["minimumPairs"], saved["minimumPairs"])
            self.assertEqual(spec["pairsFor80PercentPowerBeyondMarginAtDoubleMargin"],
                             saved["pairsFor80PercentPowerBeyondMarginAtDoubleMargin"])
            self.assertAlmostEqual(spec["development"]["exactPair"]["blockAdjustedSd"],
                                   saved["development"]["exactPair"]["blockAdjustedSd"], places=12)

    def test_historical_protected_and_quarantine_ids_never_enter_even_if_partition_passes(self):
        rows = [fixture(mid) for mid in ("understat_29084", "understat_19973", QUALITY_ID, FUTURE_ID, OTHER_ID)]
        with isolated_admission_policy():
            admitted, skips, _ = observed_census(rows, window(), PROTOCOL_DATA)
        self.assertEqual(set(admitted), {FUTURE_ID})
        self.assertEqual(skips, {"protected_or_quarantined_historical": 3, "not_future_test": 1})

    def test_partition_and_duplicate_are_detected_without_outcomes(self):
        with isolated_admission_policy(), self.assertRaisesRegex(ValueError, "Duplicate"):
            observed_census([fixture(), fixture()], window(), PROTOCOL_DATA)

    def test_quality_policy_missing_or_drift_blocks_admission(self):
        with isolated_admission_policy() as quality:
            original = quality.read_bytes()
            quality.write_bytes(original + b"\n")
            with self.assertRaisesRegex(ValueError, "Digest mismatch"):
                observed_census([fixture()], window(), PROTOCOL_DATA)
            quality.unlink()
            with self.assertRaises(FileNotFoundError):
                observed_census([fixture()], window(), PROTOCOL_DATA)

    def test_unavailable_census_retained_in_denominator(self):
        rows = {FUTURE_ID: fixture(), OTHER_ID: fixture(OTHER_ID, "missing_availability")}
        report = coverage(window(), rows, [FUTURE_ID], PROTOCOL_DATA["minimumCoverage"], 500)
        self.assertEqual(report["fraction"], .5)
        self.assertIn("minimum_paired_fraction", report["reasons"])

    def test_closed_undercovered_bundle_does_not_open_outcome_path(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary)
            release_ref = write(path / "release.json", release())
            registration = write(path / "window.json", window(release_ref["sha256"]))
            census = write(path / "census.json", [fixture()])
            closure = write(path / "closure.json", {
                "schema": "model-a-prospective-closure-v1", "windowSha256": registration["sha256"],
                "independentAuditRef": "synthetic", "censusAuditRef": "synthetic",
                "witnessedAt": "2029-07-15T00:00:00Z", "census": census, "receipts": [], "outcomes": {},
            })
            args = SimpleNamespace(window=path / "window.json", window_sha256=registration["sha256"],
                                   release=path / "release.json", closure=path / "closure.json",
                                   closure_sha256=closure["sha256"])
            from admission import read_evidence
            with isolated_admission_policy(), patch("evaluate.read_evidence", side_effect=lambda *v: read_evidence(
                    *v[:-1], datetime(2030, 1, 1, tzinfo=timezone.utc))):
                result = evaluate(args)
            self.assertEqual(result["studies"]["goals"]["status"], "inconclusive_forecast_coverage")
            self.assertEqual(result["studies"]["shots"]["status"], "inconclusive_forecast_coverage")
            self.assertNotIn("logLossMacro", result["studies"]["goals"])

    def test_untrusted_or_changed_receipt_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary)
            receipt = write(path / "source.json", {"version": 1})
            write(path / "source.json", {"version": 2})
            with self.assertRaisesRegex(ValueError, "Digest mismatch"):
                referenced_file(path, receipt)
            with self.assertRaisesRegex(ValueError, "outside"):
                referenced_file(path, {"path": "../source.json", "sha256": DIGEST})

    def test_first_seen_and_first_receipt_are_required(self):
        row = fixture(status="attested")
        date = datetime.fromisoformat(row["kickoffAt"])
        prediction = row | {"forecastAt": (date - timedelta(hours=4)).isoformat(), "goals": {"status": "unavailable"},
                            "sourceModel": {"codeHash": DIGEST, "configHash": DIGEST},
                            "shots": {"status": "predicted", "fitHash": DIGEST, "probabilities": {name: shot_vector((.9, .7, .4))
                                                                               for name in ("raw", "platt", "nb")}}}
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            receipt = write(folder / "comparison.json", {"schemaVersion": "a-prospective-variant-comparison-v1",
                            "releaseManifestSha256": DIGEST, "recordedAt": (date - timedelta(hours=3)).isoformat(),
                            "fixtures": [prediction]})
            cutoff = (date - timedelta(hours=6)).isoformat()
            row["evidence"] = {"receiptSha256": receipt["sha256"], "firstEligibleReceiptSha256": receipt["sha256"],
                               "prematchWitnessedAt": (date - timedelta(hours=2)).isoformat(), "prematchWitnessRef": "test",
                               "inputCutoffAt": cutoff, "snapshotCapturedAt": cutoff, "captureJournalRef": "test",
                               "monthlyFitReference": "test", "monthlyFitExclusionsRef": "test",
                               "monthlyFitHash": DIGEST, "monthlyFitCutoffAt": "2027-08-01T00:00:00Z",
                               "monthlyHistoryLatestAvailabilityAt": "2027-07-30T00:00:00Z",
                               "publishedInputs": [{"input": key, "publicationRef": "test", "payloadSha256": DIGEST,
                                                    "firstPublishedAt": cutoff, "firstSeenAt": cutoff}
                                                   for key in PROTOCOL_DATA["minimumInputEvidence"]["shots"]]}

            def read():
                return paired_candidates({FUTURE_ID: row}, {"receipts": [receipt]}, folder, window(),
                                         PROTOCOL_DATA, START - timedelta(days=4), {(DIGEST, DIGEST)})[0]

            self.assertEqual(set(read()["shots"]), {FUTURE_ID})
            row["evidence"]["publishedInputs"][1]["firstSeenAt"] = date.isoformat()
            with self.assertRaisesRegex(ValueError, "too late"):
                read()
            row["evidence"]["firstEligibleReceiptSha256"] = DIGEST
            with self.assertRaisesRegex(ValueError, "First eligible"):
                read()

    def test_proper_1x2_counts_once(self):
        probabilities = np.array([[.7, .2, .1, .6, .5, .4, .3, .5]])
        outcomes = np.array([[True, False, False, True, True, False, False, False]])
        log, brier = losses(probabilities, outcomes, "goals")
        self.assertEqual(log.shape, (1, 6))
        self.assertAlmostEqual(log[0, 0], -np.log(.7))
        self.assertAlmostEqual(brier[0, 0], .14)

    def test_invalid_probability_curves_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "Nonmonotonic"):
            probability_vector(shot_vector((.8, .9, .4)), "shots")
        bad = shot_vector((.8, .7, .4))
        bad["shotsUnder155"] = .9
        with self.assertRaisesRegex(ValueError, "complements"):
            probability_vector(bad, "shots")

    def test_complete_scoring_has_intervals_guardrails_and_shot_means(self):
        rows, arms, outcomes = [], [], []
        contract = window()
        for cell in contract["cohorts"]:
            year = int(cell["season"].split("/")[0])
            for week in range(32):
                kickoff = datetime(year, 7, 1, tzinfo=timezone.utc) + timedelta(days=7 * week)
                total = [12, 19, 22, 32][week % 4]
                outcomes.append({"homeGoals": 1, "awayGoals": 1, "homeShots": total - 4, "awayShots": 4})
                other = shot_vector(tuple(.7 if total > line else .3 for line in (15.5, 20.5, 25.5)))
                candidate = shot_vector(tuple(.99 if total > line else .01 for line in (15.5, 20.5, 25.5)))
                arms.append({"probabilities": {"nb": candidate, "platt": other, "raw": other},
                             "means": {"raw": total + 2, "nb": total + 1}})
                rows.append(dict(cell, kickoffAt=kickoff.isoformat()))
        protocol = deepcopy(PROTOCOL_DATA)
        protocol["statistics"]["bootstrapReplicates"] = 256
        summary = score("shots", protocol["studies"]["shots"], arms, outcomes, rows, contract, protocol)
        self.assertEqual(summary["status"], "material_probability_improvement_supported")
        self.assertAlmostEqual(summary["shotMeans"]["rmse"]["delta"], -1)
        np.testing.assert_allclose(summary["shotMeans"]["rmse"]["descriptiveCi"], [-1, -1])
        self.assertLess(summary["logLossMacro"]["familywiseAdjustedCi"][1], -.006)

    def test_blend_uses_attested_fresh_authentic_board_for_same_head(self):
        prediction = {"forecastAt": "2027-07-01T10:00:00Z",
                      "shots": {"probabilities": {name: shot_vector((.9, .7, .4)) for name in ("raw", "platt", "nb")}},
                      "postBlend": []}
        row = {"status": "predicted", "selection": "shotsOver155", "boardId": "board-1", "rowId": "row-a",
               "bookmaker": "book-test", "modelWeight": .5, "marketProbabilityNoVig": .7,
               "probabilities": {name: .78 for name in ("raw", "platt", "nb")},
               "nativeSelectionProbabilities": {name: .8 for name in ("raw", "platt", "nb")},
               "quote": {"selection": "shotsOver155", "source": "odds_api", "timestampEvidence": "provider_update",
                         "priceType": "prematch", "bookmaker": "book-test", "odds": 1.4,
                         "updatedAt": "2027-07-01T09:59:00Z", "capturedAt": "2027-07-01T09:59:59Z"}}
        prediction["postBlend"] = [row]
        self.assertEqual(attested_rows("shots", prediction, {}), {})
        evidence = {"postBlendAuditRef": "synthetic", "postBlendBoardIds": ["board-1"]}
        found = attested_rows("shots", prediction, evidence)
        shape = prediction["shots"] | {"postBlend": found}
        diag = diagnostics("shots", [shape], [[True, False, False]], PROTOCOL_DATA["studies"]["shots"])
        self.assertAlmostEqual(diag["markets"]["shotsOver155"]["postBlend"]["nb"]["logLoss"], -np.log(.78))
        self.assertAlmostEqual(diag["markets"]["shotsOver155"]["postBlendNativeSelection"]["nb"]["logLoss"], -np.log(.8))
        self.assertEqual(diag["markets"]["shotsOver205"]["pairs"], 0)
        row["quote"]["usedSyntheticOdds"] = True
        self.assertEqual(attested_rows("shots", prediction, evidence), {})


if __name__ == "__main__":
    unittest.main()
