#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

[[ "${SHADOW_SOURCE_ID:-}" =~ ^[1-9][0-9]*$ && "${SHADOW_SOURCE_ATTEMPT:-}" =~ ^[1-9][0-9]*$ &&
  "${SHADOW_SOURCE_SHA:-}" =~ ^[a-f0-9]{40}$ && "$(git rev-parse HEAD)" == "$SHADOW_SOURCE_SHA" ]] ||
  fail 'The checked-out shadow input does not match the verified Nightly revision.'
[[ -n "${MODEL_A_SHADOW_RECIPIENT_PEM:-}" ]] || fail 'The shadow encryption recipient is missing.'
[[ -n "${TURSO_DATABASE_URL:-}" && -n "${TURSO_WATCHDOG_READONLY_TOKEN:-}" ]] ||
  fail 'The dedicated read-only shadow database connection is missing.'

output="$RUNNER_TEMP/model-a-shadow.cms"
[[ ! -e "$output" && ! -L "$output" ]] || fail 'The encrypted shadow output path already exists.'
private=$(mktemp -d "$RUNNER_TEMP/model-a-shadow.XXXXXXXX")
trap 'rm -rf -- "$private"' EXIT

recipient="$private/recipient.pem"
printf '%s\n' "$MODEL_A_SHADOW_RECIPIENT_PEM" | tr -d '\r' > "$recipient"
if [[ "$(grep -c '^-----BEGIN ' "$recipient")" != 1 || "$(grep -c '^-----END ' "$recipient")" != 1 ]] ||
  ! openssl x509 -in "$recipient" -checkend 0 -noout > /dev/null 2>&1 ||
  ! openssl x509 -in "$recipient" -pubkey -noout > "$private/recipient-pubkey.pem" 2>/dev/null ||
  ! openssl rsa -pubin -in "$private/recipient-pubkey.pem" -noout > /dev/null 2>&1; then
  fail 'The shadow recipient must be one valid RSA certificate.'
fi

cd backend
run_id="github-actions:$SHADOW_SOURCE_ID"
if ! node scripts/model-a-nightly-shadow-export.js stage-input --run-id "$run_id" --out "$private/stage.json" \
  > "$private/stage.log" 2> "$private/stage.err"; then
  if grep -Eq '^\{"ok":false,"code":"(nightly_run_not_found|no_prematch_stage_observations)"\}$' "$private/stage.err"; then
    printf 'archived=false\n' >> "$GITHUB_OUTPUT"
    printf '%s\n' 'No eligible committed pre-match shadow observations were available.'
    exit 0
  fi
  fail 'The read-only Nightly stage export failed.'
fi
node experiments/a-count-inputs/produce.cjs --stage-input "$private/stage.json" --out "$private/counts.json" \
  > "$private/counts.log" 2> "$private/counts.err" || fail 'The monthly shadow counts receipt could not be created.'
env -u TURSO_DATABASE_URL -u TURSO_WATCHDOG_READONLY_TOKEN \
  node experiments/a-prospective-variants/compare.cjs --input "$private/stage.json" \
  --features "$private/counts.json" --output "$private/comparison.json" \
  > "$private/compare.log" 2> "$private/compare.err" || fail 'The offline shadow comparison failed.'

node - "$private" "$run_id" > "$private/origin.json" 2> "$private/origin.err" <<'NODE' ||
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const [, , directory, runId] = process.argv;
const files = ['stage.json', 'counts.json', 'comparison.json'];
const bytes = files.map(file => readFileSync(join(directory, file)));
const [stage, counts, comparison] = bytes.map(value => JSON.parse(value));
if ([stage, counts, comparison].some(value => value.runId !== runId)
    || counts.sourceStageInputContentSha256 !== stage.contentSha256
    || comparison.sourceContentSha256 !== stage.contentSha256
    || comparison.sourceFeatureContentSha256 !== counts.contentSha256) {
  process.exitCode = 1;
} else {
  const fileSha256 = Object.fromEntries(files.map((file, index) =>
    [file, createHash('sha256').update(bytes[index]).digest('hex')]));
  process.stdout.write(JSON.stringify({
    schemaVersion: 'model-a-nightly-shadow-archive-v1',
    runId,
    sourceRunAttempt: Number(process.env.SHADOW_SOURCE_ATTEMPT),
    sourceCommit: process.env.SHADOW_SOURCE_SHA,
    shadowRunId: process.env.GITHUB_RUN_ID,
    releaseManifestSha256: comparison.releaseManifestSha256,
    fileSha256,
  }) + '\n');
}
NODE
  fail 'The shadow receipts could not be bound to the verified source run.'

if ! (tar -czf - -C "$private" stage.json counts.json comparison.json origin.json |
  openssl cms -encrypt -binary -aes-256-gcm -outform DER -out "$private/archive.cms" \
    -recip "$recipient" -keyopt rsa_padding_mode:oaep -keyopt rsa_oaep_md:sha256 -keyopt rsa_mgf1_md:sha256) \
  > /dev/null 2> "$private/encryption.err"; then
  fail 'Shadow evidence could not be encrypted.'
fi
[[ -s "$private/archive.cms" ]] && ln "$private/archive.cms" "$output" ||
  fail 'The encrypted Shadow archive could not be published locally.'
printf 'archived=true\n' >> "$GITHUB_OUTPUT"
printf '%s\n' 'Encrypted Shadow archive is ready for upload.'
