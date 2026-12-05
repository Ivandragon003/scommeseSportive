// Finite synthetic scheduling adapter for legacy store/quote regression fixtures.
// Production ResearchRuntime exposes preparation only and has no worker lifecycle.
const { ResearchRuntime } = require('../../dist/research/ResearchRuntime');
const { T15Scheduler } = require('../../dist/research/T15Scheduler');
class FiniteResearchRuntime extends ResearchRuntime {
  constructor(db, options = {}) {
    super(db, options);
    const clock = options.clock ?? (() => new Date());
    const scheduler = new T15Scheduler({ clock,
      synchronize: async (now) => {
        const fixtures = await db.getUpcomingMatches({ nowIso: now,
          untilIso: new Date(Date.parse(now) + 48 * 3600000).toISOString(), limit: 1000 });
        await db.research.syncJobs(fixtures.map((row) => ({ matchId: row.match_id, kickoffAt: row.date })));
      },
      claimDueJobs: (now) => db.research.claimDueJobs(now),
      prepare: (job, now) => this.prepare(job, now),
      commitBatch: (jobs, now, order) => db.research.commitBatch(jobs.map((prepared) => ({
        jobId: prepared.job.id, leaseToken: prepared.job.leaseToken, inputSnapshot: prepared.inputSnapshot,
        decisions: prepared.decisions.map((decision) => ({ ...decision, market: String(decision.market ?? '') })),
      })), now, order),
      finishJob: async (job, outcome) => {
        try { await db.research.finishJob(job.id, job.leaseToken, outcome); }
        catch (error) {
          if (outcome.reason !== 'kickoff_changed' || !/Research job lease lost/.test(String(error.message))) throw error;
          const current = (await db.research.listJobs()).find((entry) => entry.id === job.id);
          const changed = current && Date.parse(current.kickoffAt) !== Date.parse(job.kickoffAt);
          const replaced = current?.status === 'CLAIMED' && current.leaseToken !== job.leaseToken;
          if (!changed || (!['PENDING', 'MISSED', 'CANCELLED'].includes(current.status) && !replaced)) throw error;
        }
      },
    });
    this.tick = () => scheduler.tick();
  }
}
module.exports = { FiniteResearchRuntime };
