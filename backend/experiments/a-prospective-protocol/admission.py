"""Verify offline files against externally witnessed registration and closure."""

import hashlib
import re
from collections import Counter
from datetime import datetime, timedelta, timezone
from functools import lru_cache

from design import HERE, PROTOCOL, ROOT, load, sha256, verify, verify_source
from paired_scores import LEAGUES


POWER = HERE / "power.json"
PARTITION = "prospective-residual-v1"
METHOD_SOURCES = ("admission.py", "blend_diagnostics.py", "design.py", "evaluate.py", "paired_scores.py")
MATCH_ID = re.compile(r"understat_[1-9][0-9]*")
SEASON_ID = re.compile(r"20\d\d/20\d\d")
SHA256 = re.compile(r"[a-f0-9]{64}")
CENSUS_STATES = {"attested", "missing_forecast", "missing_availability", "quarantined", "kickoff_changed", "cancelled"}
SETTLEMENT_STATES = {"confirmed", "missing", "ambiguous", "quarantined"}


def must(condition, reason):
    if not condition:
        raise ValueError(reason)


def utc(value):
    parsed = datetime.fromisoformat(value)
    must(parsed.utcoffset() == timedelta(0) and "T" in value, "Expected UTC instant")
    return parsed.astimezone(timezone.utc)


def unique(rows, key):
    indexed = {row[key]: row for row in rows}
    must(len(indexed) == len(rows), f"Duplicate {key}")
    return indexed


def future_test(match_id):
    # Same published identity partition as ResearchProspectiveEvidence.ts.
    prefix = hashlib.sha256(f"{PARTITION}:{match_id}".encode()).digest()[:4]
    return int.from_bytes(prefix, "big") % 100 >= 80


def referenced_file(parent, reference):
    path = (parent / reference["path"]).resolve()
    must(path.is_relative_to(parent.resolve()), "Evidence path outside closure directory")
    verify(path, reference["sha256"])
    return path


def season_for(kickoff):
    year = kickoff.year if kickoff.month >= 7 else kickoff.year - 1
    return f"{year}/{year + 1}"


def matching_release(release_path, protocol):
    release = load(release_path)
    pins = protocol["sourcePins"]
    expected_recipes = {key: value["candidateRecipeSha256"] for key, value in protocol["studies"].items()}
    expected_sources = {
        "goalRecipe": pins["artifacts/a-followup/calibration/shadow-config.json"],
        "nativeSamples": pins["artifacts/a-followup/calibration/native-samples.json"],
        "shotRecipe": pins["artifacts/a-followup/shots/exploratory-candidate.json"],
        "shotControl": pins["artifacts/a-followup/shots/frozen-a0-calibration.json"],
    }
    must(release["schema"] == "a-offline-variant-release-v1" and release["eligibility"] == "technical_only"
         and release["frozenRecipeSha256"] == expected_recipes
         and all(release["sourceFilesSha256"].get(key) == value for key, value in expected_sources.items())
         and set(release["competitions"]) == set(LEAGUES), "Release changes a registered sporting recipe or control")
    identities = release["correctedAppIdentities"]
    must(identities and all(SHA256.fullmatch(item["codeHash"]) and SHA256.fullmatch(item["configHash"])
                            for item in identities), "No verified corrected producer identity in the release")
    return {(item["codeHash"], item["configHash"]) for item in identities}


def window_config(window_path, expected_digest, release_path, protocol, power, now):
    verify(window_path, expected_digest)
    window = load(window_path)
    must(window["schema"] == "model-a-prospective-window-v1", "Invalid window schema")
    must(window["protocolSha256"] == sha256(PROTOCOL) == power["protocolSha256"]
         and window["powerSha256"] == sha256(POWER), "Window does not bind the frozen design")
    verify(release_path, window["releaseManifestSha256"])
    must(set(window["methodSourcesSha256"]) == set(METHOD_SOURCES), "Window lacks pinned evaluator sources")
    for name in METHOD_SOURCES:
        verify(HERE / name, window["methodSourcesSha256"][name])
    cohorts = window["cohorts"]
    must(len(cohorts) == len({(entry["competition"], entry["season"]) for entry in cohorts})
         and {entry["competition"] for entry in cohorts} == set(LEAGUES), "Incomplete or duplicate league-season cohorts")
    seasons = {entry["season"] for entry in cohorts}
    must(len(seasons) >= protocol["minimumCoverage"]["seasons"]
         and all(SEASON_ID.fullmatch(season) for season in seasons)
         and {(entry["competition"], entry["season"]) for entry in cohorts}
         == {(league, season) for league in LEAGUES for season in seasons}, "Incomplete season coverage")
    minimum = protocol["minimumCoverage"]
    start, end = utc(window["startsAt"]), utc(window["endsBefore"])
    start_year, end_year = (int(season_for(date).split("/")[0]) for date in (start, end - timedelta(microseconds=1)))
    must(seasons == {f"{year}/{year + 1}" for year in range(start_year, end_year + 1)},
         "League-season cohorts must span the entire registered window")
    freeze, published = utc(window["frozenAt"]), utc(window["witnessedAt"])
    must(window["authorizationRef"] and window["registrationRef"] and window["cohortIsolationRef"]
         and freeze <= published <= start - timedelta(hours=minimum["maximumHoursBeforeKickoff"])
         and start >= utc(protocol["earliestPossibleWindowStart"])
         and end - start >= timedelta(days=minimum["minimumWindowDays"]), "Registration must precede the observation window")
    must(start <= now and end + timedelta(days=minimum["settlementLagDays"]) <= now,
         "Fixed observation window and settlement lag have yet to close")
    must(window["resultSource"] == "understat" and window["partition"] == PARTITION, "Wrong settlement source or partition")
    required = window["requiredInputs"]
    must(set(required) == set(protocol["minimumInputEvidence"]) and all(
         set(protocol["minimumInputEvidence"][study]) <= set(required[study])
         and len(required[study]) == len(set(required[study])) for study in required), "Registered feature coverage missing")
    return window


def frozen_exclusions(protocol, root=ROOT):
    original_name = "backend/src/research/original-holdout-policy.json"
    quarantine_name = "backend/src/research/challenger-data-quarantine.json"
    quality_name = "artifacts/a-scientific-review/data/admission-policy.json"
    partition_name = "backend/src/research/ResearchProspectiveEvidence.ts"
    for name in (original_name, quarantine_name, quality_name, partition_name):
        verify_source(root, name, protocol["sourcePins"][name])
    original, quarantine, quality = (load(root / name) for name in (original_name, quarantine_name, quality_name))
    exclusions = set(original["protectedOriginalFinalMatchIds"])
    exclusions.update(row["matchId"] for row in quarantine["entries"])
    for match_ids in quality["exclusions_by_reason"].values():
        exclusions.update(match_ids)
    return exclusions, max(utc(original["newIndependentForecastsAfter"]), utc(quality["archive_cutoff"]))


def observed_census(census, window, protocol):
    permitted = {(s["competition"], s["season"]) for s in window["cohorts"]}
    start, end = utc(window["startsAt"]), utc(window["endsBefore"])
    exclusions, cutoff = frozen_exclusions(protocol)
    eligible = {}
    skipped = {"protected_or_quarantined_historical": 0, "not_future_test": 0}
    for match_id, row in unique(census, "matchId").items():
        kickoff = utc(row["kickoffAt"])
        must(MATCH_ID.fullmatch(match_id) and (row["competition"], row["season"]) in permitted
             and row["season"] == season_for(kickoff) and start <= kickoff < end, "Fixture outside registered census")
        must(row["status"] in CENSUS_STATES, "Unexpected census status")
        if match_id in exclusions:
            skipped["protected_or_quarantined_historical"] += 1
        elif not future_test(match_id):
            skipped["not_future_test"] += 1
        else:
            eligible[match_id] = row
    return eligible, skipped, cutoff


def paired_candidates(census, bundle, directory, window, protocol, cutoff, producer_identities):
    from blend_diagnostics import attested_rows

    references = unique(bundle["receipts"], "sha256")

    @lru_cache(maxsize=None)
    def receipt(digest):
        value = load(referenced_file(directory, references[digest]))
        must(value["schemaVersion"] == "a-prospective-variant-comparison-v1"
             and value["releaseManifestSha256"] == window["releaseManifestSha256"],
             "Wrong prediction release")
        return utc(value["recordedAt"]), unique(value["fixtures"], "matchId")

    studies = {study: {} for study in protocol["studies"]}
    abstentions = {study: Counter() for study in protocol["studies"]}
    for match_id, row in census.items():
        if row["status"] != "attested":
            for counts in abstentions.values():
                counts[row["status"]] += 1
            continue
        evidence = row["evidence"]
        recorded_at, fixture_receipts = receipt(evidence["receiptSha256"])
        prediction = fixture_receipts[match_id]
        kickoff, forecast = utc(row["kickoffAt"]), utc(prediction["forecastAt"])
        sealed = utc(evidence["prematchWitnessedAt"])
        cutoff_at = utc(evidence["inputCutoffAt"])
        captured_at = utc(evidence["snapshotCapturedAt"])
        must(forecast > cutoff and utc(window["witnessedAt"]) <= forecast
             and kickoff - timedelta(hours=protocol["minimumCoverage"]["maximumHoursBeforeKickoff"]) <= forecast
             and cutoff_at <= captured_at <= forecast
             <= recorded_at <= sealed < kickoff and evidence["prematchWitnessRef"], "Forecast lacks prematch witness")
        must(evidence["firstEligibleReceiptSha256"] == evidence["receiptSha256"]
             and evidence["captureJournalRef"], "First eligible observation unverified")
        identifiers = ("matchId", "competition", "kickoffAt", "inputId", "inputHash", "packetHash")
        must(all(prediction[key] == row[key] for key in identifiers), "Fixture or input binding mismatch")
        must(all(SHA256.fullmatch(row[key]) for key in ("inputHash", "packetHash")), "Malformed input digest")
        proofs = unique(evidence["publishedInputs"], "input")
        for study, spec in protocol["studies"].items():
            arm = prediction[study]
            must(arm["status"] in {"predicted", "unavailable"}, "Unknown prediction status")
            if arm["status"] != "predicted":
                abstentions[study]["model_unavailable/" + arm.get("reason", "unspecified")] += 1
                continue
            model = prediction["sourceModel"]
            must((model["codeHash"], model["configHash"]) in producer_identities,
                 "Unregistered corrected source model")
            names = window["requiredInputs"][study]
            must(all(name in proofs and proofs[name]["publicationRef"] and SHA256.fullmatch(proofs[name]["payloadSha256"])
                     and utc(proofs[name]["firstPublishedAt"]) <= utc(proofs[name]["firstSeenAt"]) <= cutoff_at
                     for name in names),
                 "Provider availability absent or too late")
            if study == "shots":
                monthly_cutoff = kickoff.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
                must(evidence["monthlyFitReference"] and evidence["monthlyFitExclusionsRef"]
                     and SHA256.fullmatch(evidence["monthlyFitHash"]) and arm["fitHash"] == evidence["monthlyFitHash"]
                     and utc(evidence["monthlyFitCutoffAt"]) == monthly_cutoff
                     and utc(evidence["monthlyHistoryLatestAvailabilityAt"]) < monthly_cutoff <= cutoff_at,
                     "Monthly fit history or holdout exclusions unverified")
            must(all(name in arm["probabilities"] for name in (spec["candidate"], spec["reference"], spec["diagnostic"])),
                 "Registered comparison incomplete")
            studies[study][match_id] = arm | {"postBlend": attested_rows(study, prediction, evidence)}
    return studies, abstentions


def read_evidence(window_path, window_digest, release_path, closure_path, closure_digest, now):
    protocol, power = load(PROTOCOL), load(POWER)
    window = window_config(window_path, window_digest, release_path, protocol, power, now)
    identities = matching_release(release_path, protocol)
    verify(closure_path, closure_digest)
    bundle = load(closure_path)
    must(bundle["schema"] == "model-a-prospective-closure-v1" and bundle["windowSha256"] == window_digest.lower()
         and bundle["independentAuditRef"] and bundle["censusAuditRef"], "Unbound or unaudited scientific closure")
    deadline = utc(window["endsBefore"]) + timedelta(days=protocol["minimumCoverage"]["settlementLagDays"])
    must(deadline <= utc(bundle["witnessedAt"]) <= now, "Closure witnessed outside reporting period")
    folder = closure_path.parent
    census = load(referenced_file(folder, bundle["census"]))
    eligible, skipped, cutoff = observed_census(census, window, protocol)
    predictions, abstentions = paired_candidates(eligible, bundle, folder, window, protocol, cutoff, identities)
    return protocol, power, window, eligible, skipped, predictions, abstentions, bundle["outcomes"], deadline


def read_outcomes(folder, reference, census, deadline):
    outcomes = unique(load(referenced_file(folder, reference)), "matchId")
    must(set(outcomes) <= set(census), "Settlement includes a fixture outside the eligible FUTURE_TEST census")
    for match_id, outcome in outcomes.items():
        must(outcome["status"] in SETTLEMENT_STATES, "Unexpected settlement status")
        if outcome["status"] != "confirmed":
            continue
        kickoff = utc(census[match_id]["kickoffAt"])
        must(outcome["kickoffAt"] == census[match_id]["kickoffAt"] and outcome["source"] == "understat"
             and outcome["publicationRef"] and outcome["revisionCheckRef"]
             and kickoff < utc(outcome["publishedAt"]) <= deadline, "Invalid final result provenance")
        must(all(type(outcome[key]) is int and outcome[key] >= 0 for key in ("homeGoals", "awayGoals")),
             "Invalid final score")
        counts = (outcome.get("homeShots"), outcome.get("awayShots"))
        must(all(value is None or (type(value) is int and value >= 0) for value in counts), "Invalid shots final")
    return outcomes
