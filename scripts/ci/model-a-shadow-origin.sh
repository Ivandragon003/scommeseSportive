#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; exit 1; }
skip() { printf '%s\n' "$1"; printf 'collect=false\n' >> "$GITHUB_OUTPUT"; exit 0; }
api() { gh api "$@" 2>/dev/null; }

nightly_path='.github/workflows/nightly-sync.yml'
shadow_path='.github/workflows/model-a-nightly-shadow.yml'
[[ "${GITHUB_EVENT_NAME:-}" == workflow_run &&
  "${GITHUB_REPOSITORY:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ &&
  "${GITHUB_REPOSITORY_ID:-}" =~ ^[1-9][0-9]*$ &&
  "${GITHUB_SHA:-}" =~ ^[a-f0-9]{40}$ ]] || fail 'Shadow origin context is invalid.'

origin=$(jq -er --arg repo "$GITHUB_REPOSITORY" --arg repo_id "$GITHUB_REPOSITORY_ID" '
  select(.action == "completed" and .workflow_run.conclusion == "success"
    and .repository.full_name == $repo and (.repository.id | tostring) == $repo_id
    and .workflow_run.head_repository.full_name == $repo and (.workflow_run.head_repository.id | tostring) == $repo_id
    and .workflow_run.head_branch == .repository.default_branch
    and (.workflow_run.event == "schedule" or .workflow_run.event == "workflow_dispatch"))
  | [.workflow_run.id, .workflow_run.run_attempt, .workflow_run.head_sha, .repository.default_branch] | @tsv
' "$GITHUB_EVENT_PATH" 2>/dev/null) || fail 'Shadow origin is outside the trusted Nightly workflow.'
IFS=$'\t' read -r source_id source_attempt source_sha default_branch <<< "$origin"
[[ "$source_id" =~ ^[1-9][0-9]*$ && "$source_attempt" =~ ^[1-9][0-9]*$ &&
  "$source_sha" =~ ^[a-f0-9]{40}$ && "$GITHUB_REF" == "refs/heads/$default_branch" ]] ||
  fail 'Shadow origin has an invalid commit or branch.'
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] &&
  git merge-base --is-ancestor "$source_sha" "$GITHUB_SHA" 2>/dev/null ||
  fail 'Shadow source commit is outside the trusted default-branch history.'

repo_api="repos/$GITHUB_REPOSITORY/actions"
workflow=$(api "$repo_api/workflows/nightly-sync.yml") || fail 'Cannot verify the Nightly workflow.'
workflow_id=$(jq -er --arg path "$nightly_path" 'select(.path == $path) | .id' <<< "$workflow") ||
  fail 'Nightly workflow identity changed.'
attempt_api="$repo_api/runs/$source_id/attempts/$source_attempt"
attempt=$(api "$attempt_api") || fail 'Cannot verify the Nightly run attempt.'
jq -e --arg id "$source_id" --arg attempt "$source_attempt" --arg sha "$source_sha" \
  --arg branch "$default_branch" --arg path "$nightly_path" --arg workflow "$workflow_id" \
  --arg repo_id "$GITHUB_REPOSITORY_ID" '
    (.id | tostring) == $id and (.run_attempt | tostring) == $attempt
    and (.workflow_id | tostring) == $workflow
    and (.path == $path or .path == ($path + "@refs/heads/" + $branch))
    and (.repository.id | tostring) == $repo_id and (.head_repository.id | tostring) == $repo_id
    and .head_branch == $branch and .head_sha == $sha
    and (.event == "schedule" or .event == "workflow_dispatch")
    and .status == "completed" and .conclusion == "success"
  ' <<< "$attempt" >/dev/null || fail 'Nightly run attempt did not match the authenticated workflow.'

jobs=$(api --paginate --slurp "$attempt_api/jobs?per_page=100") || fail 'Cannot verify the Nightly job steps.'
ran=$(jq -er --arg id "$source_id" --arg sha "$source_sha" '
  [.[] .jobs[] | select(.name == "nightly-sync")] | if length > 1 then error("ambiguous job") else
    any(.[]; (.run_id | tostring) == $id and .head_sha == $sha
      and .status == "completed" and .conclusion == "success"
      and any(.steps[]; .name == "Run nightly sync" and .status == "completed" and .conclusion == "success")
      and any(.steps[]; .name == "Confirm enabled A/C completion" and .status == "completed" and .conclusion == "success"))
    | tostring
  end
' <<< "$jobs" 2>/dev/null) || fail 'Nightly job evidence could not be interpreted.'
[[ "$ran" == true ]] || skip 'Shadow skipped because this Nightly attempt did not execute and confirm A/C.'

artifact="model-a-nightly-shadow-$source_id-$source_sha"
deliveries=$(api --paginate --slurp --method GET "$repo_api/artifacts" -f name="$artifact" -f per_page=100) ||
  fail 'Cannot check for an existing encrypted Shadow delivery.'
delivery_runs=$(jq -r --arg artifact "$artifact" --arg repo_id "$GITHUB_REPOSITORY_ID" --arg branch "$default_branch" '
  [.[] .artifacts[] | select(.name == $artifact and .expired == false and .size_in_bytes > 0
    and (.workflow_run.repository_id | tostring) == $repo_id and (.workflow_run.head_repository_id | tostring) == $repo_id
    and .workflow_run.head_branch == $branch) | .workflow_run.id | tostring | select(test("^[1-9][0-9]*$"))]
  | unique | .[]
' <<< "$deliveries") || fail 'Encrypted Shadow artifact lookup failed.'
while IFS= read -r delivery_id; do
  [[ -n "$delivery_id" ]] || continue
  delivery=$(api "$repo_api/runs/$delivery_id") || fail 'Cannot verify the existing Shadow delivery origin.'
  if jq -e --arg path "$shadow_path" --arg branch "$default_branch" --arg repo_id "$GITHUB_REPOSITORY_ID" '
    (.path == $path or .path == ($path + "@refs/heads/" + $branch)) and .event == "workflow_run"
    and (.repository.id | tostring) == $repo_id and (.head_repository.id | tostring) == $repo_id
    and .head_branch == $branch
  ' <<< "$delivery" >/dev/null; then
    skip 'The encrypted Shadow archive already exists for this Nightly run.'
  fi
done <<< "$delivery_runs"

printf 'collect=true\nsource_id=%s\nsource_attempt=%s\nsource_sha=%s\nartifact_name=%s\n' \
  "$source_id" "$source_attempt" "$source_sha" "$artifact" >> "$GITHUB_OUTPUT"
