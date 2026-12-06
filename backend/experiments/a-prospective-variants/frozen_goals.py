"""Apply one frozen coefficient bundle to a verified corrected sporting vector."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import sys


KEYS = tuple(json.loads(Path(__file__).with_name('PROTOCOL.json').read_text(encoding='utf-8'))['scoreKeys'])
PROJECTION = '1x2-normalize+pair-midpoint+totals-pava-v1'
SHA = re.compile(r'^[a-f0-9]{64}$')
EPS = 1e-6


def canonical_sha256(value):
    encoded = json.dumps(value, allow_nan=False, sort_keys=True, separators=(',', ':'), ensure_ascii=True)
    return hashlib.sha256(encoded.encode('ascii')).hexdigest()


def is_probability(value):
    return type(value) in (float, int) and math.isfinite(value) and 0 <= value <= 1


def validate_vector(values):
    if len(values) != len(KEYS) or not all(is_probability(value) for value in values):
        raise ValueError('missing_or_invalid_sporting_probability')


def isotonic_decreasing(values):
    blocks = []
    for value in values:
        blocks.append((value, 1))
        while len(blocks) > 1 and blocks[-2][0] / blocks[-2][1] < blocks[-1][0] / blocks[-1][1]:
            right, n_right = blocks.pop()
            left, n_left = blocks.pop()
            blocks.append((left + right, n_left + n_right))
    return [total / count for total, count in blocks for _ in range(count)]


def project(values):
    validate_vector(values)
    mass = sum(values[:3])
    if mass <= 0:
        raise ValueError('degenerate_1x2_vector')
    projected = [p / mass for p in values[:3]]
    overs = [(values[index] + 1 - values[index + 1]) / 2 for index in range(3, 13, 2)]
    for p in isotonic_decreasing(overs):
        projected.extend((p, 1 - p))
    yes = (values[-2] + 1 - values[-1]) / 2
    projected.extend((yes, 1 - yes))
    validate_vector(projected)
    return projected


def mapper(probability, curve):
    if not isinstance(curve, dict) or set(curve) != {'slope', 'intercept'}:
        raise ValueError('invalid_platt_coefficients')
    slope, intercept = curve['slope'], curve['intercept']
    if (type(slope) not in (int, float) or type(intercept) not in (int, float) or
            not math.isfinite(slope) or not math.isfinite(intercept) or slope < 0):
        raise ValueError('invalid_platt_coefficients')
    if slope == 1 and intercept == 0 or probability in (0, 1):
        return probability
    p = max(EPS, min(1 - EPS, probability))
    z = slope * math.log(p / (1 - p)) + intercept
    return 1 / (1 + math.exp(-z)) if z >= 0 else math.exp(z) / (1 + math.exp(z))


def coefficients(artifact, competition):
    if competition not in artifact['competitions']:
        raise ValueError('competition_outside_frozen_recipe')
    if artifact['algorithm'] == 'platt_pooled_selection':
        return [artifact['pooledSelection'][key] for key in KEYS]
    if artifact['algorithm'] == 'platt_same_family':
        league = artifact['leagueFamily'][competition]
        return [league['byFamily'].get(family, league['global']) for family in artifact['keyFamilies']]
    raise ValueError('unknown_frozen_algorithm')


def apply(artifact, packet):
    signature = dict(artifact)
    claimed = signature.pop('recipeSha256', None)
    if (artifact.get('schema') != 'a-corrected-calibration-shadow-v1' or
            artifact.get('researchOnly') is not True or artifact.get('projection') != PROJECTION or
            artifact.get('scoreKeys') != list(KEYS) or not isinstance(claimed, str) or not SHA.fullmatch(claimed) or
            canonical_sha256(signature) != claimed):
        raise ValueError('invalid_frozen_recipe_hash_or_schema')
    identity = artifact.get('baselineIdentity')
    if (not isinstance(identity, dict) or identity.get('modelFamily') != 'A' or
            not SHA.fullmatch(identity.get('codeHash', '')) or not SHA.fullmatch(identity.get('configHash', '')) or
            identity.get('inputStage') != 'native_sporting_precalibration_single_scale_corrected' or
            identity.get('parameterContract') != {
                'schema': 'model-a-legacy-home-advantage-attestation-v1',
                'producerId': 'FrozenNativeAdapter.fitSnapshotParameters.applyHomeAdvantageScale',
                'homeAdvantageEncoding': 'effective', 'scaleApplied': 0.5,
            } or packet.get('baselineIdentity') != identity):
        raise ValueError('model_identity_mismatch')
    raw = [packet['probabilities'][key] for key in KEYS]
    validate_vector(raw)
    estimates = [mapper(p, curve) for p, curve in zip(raw, coefficients(artifact, packet['competition']), strict=True)]
    return {'probabilities': dict(zip(KEYS, project(estimates), strict=True)), 'recipeSha256': claimed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('config', type=Path)
    args = parser.parse_args()
    try:
        evidence = json.loads(args.config.read_text(encoding='utf-8'))
        packet = json.load(sys.stdin)
        print(json.dumps(apply(evidence, packet), separators=(',', ':'), allow_nan=False))
    except (ValueError, KeyError, TypeError) as error:
        sys.exit(str(error))


if __name__ == '__main__':
    main()
