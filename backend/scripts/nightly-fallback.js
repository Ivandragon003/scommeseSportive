#!/usr/bin/env node
// Only GitHub Actions metadata. The target Nightly owns admission, quotes and virtual accounting.
const { githubReader, romeDay, romeTime, validTime, SYNC_STEP } = require('./nightly-schedule-guard');

async function checkFallback({ now = new Date(), token, repository, dryRun = true, fetchImpl = fetch }) {
  const day = romeDay(now);
  const primaryAt = romeTime(day, 3, 7);
  const result = (reason, extra) => ({ day, dryRun, reason, ...extra });
  if (now < primaryAt) return result('before_primary_schedule');

  const api = githubReader({ token, repository, fetchImpl });
  const workflow = 'https://api.github.com/repos/' + repository + '/actions/workflows/nightly-sync.yml';
  const options = { redirect: 'error', headers: { Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'Cache-Control': 'no-cache' } };
  const response = await fetchImpl(workflow, { ...options, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('nightly_workflow_unavailable');
  const metadata = await response.json();
  if (metadata.path !== '.github/workflows/nightly-sync.yml' || !metadata.state) throw new Error('nightly_workflow_identity_invalid');
  if (metadata.state !== 'active') return result('nightly_workflow_disabled');

  // An ordinary attempt (including failure) leaves retries to the Nightly's native schedule.
  // The target run itself is the durable daily record of a fallback dispatch.
  const today = await api.runs(romeTime(day, 0).toISOString());
  for (const run of today) {
    if (run.head_branch !== 'main' || run.path?.split('@')[0] !== metadata.path ||
        !validTime(run.created_at) || !/^\d+$/.test(String(run.id))) throw new Error('github_run_identity_invalid');
    if (romeDay(run.created_at) !== day || !['schedule', 'workflow_dispatch'].includes(run.event)) continue;
    if (run.status !== 'completed' || Date.parse(run.created_at) >= primaryAt.getTime()) {
      return result('daily_run_present', { runId: run.id });
    }
    // A dispatch created before 03:07 may actually have started ordinary work afterwards.
    const jobs = await api.jobs(run.id);
    if (jobs.some((job) => job.steps?.some((step) => step.name === SYNC_STEP &&
        step.conclusion !== 'skipped' && validTime(step.started_at) && Date.parse(step.started_at) >= primaryAt.getTime()))) {
      return result('daily_run_present', { runId: run.id });
    }
  }
  // Cover runs that crossed midnight. A previous day's queued zero-job orphan
  // cannot be executing and should not block future daily dispatches.
  const active = await api.activeRuns();
  if (active.length) return result('nightly_in_progress', { runId: active[0].id });
  if (dryRun) return result('would_dispatch');
  const dispatch = await fetchImpl(workflow + '/dispatches', { ...options, method: 'POST',
    headers: { ...options.headers, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000), body: JSON.stringify({ ref: 'main' }) });
  if (!dispatch.ok) throw new Error('nightly_dispatch_failed_' + dispatch.status);
  return result('ordinary_nightly_dispatched');
}

module.exports = { checkFallback };
if (require.main === module) {
  checkFallback({ token: process.env.GITHUB_TOKEN, repository: process.env.GITHUB_REPOSITORY,
    dryRun: process.env.GITHUB_EVENT_NAME !== 'workflow_run' })
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
