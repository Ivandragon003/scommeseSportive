'use strict';
// Aggregates replay predictions: 1X2 (multiclass log loss / Brier) and Over 2.5, paired deltas vs the "full" arm,
// league-week block bootstrap (2000 replicates, fixed seed). Prints/writes aggregates only.
// Usage: node summarize.js <predictions.jsonl> <summary.json>
const fs = require('node:fs');
const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map(JSON.parse);
const BASE = 'full';
const arms = Object.keys(rows[0].arms);
const VARIANTS = arms.flatMap(a => a === 'goals_only' ? [[a, 'ens'], [a, 'dcOnly']] : [[a, 'ens']]);
const clip = p => Math.min(1 - 1e-15, Math.max(1e-15, p));
function scores(r, arm, kind) {
  const p = r.arms[arm][kind];
  const o = r.hg > r.ag ? 'h' : r.hg === r.ag ? 'd' : 'a';
  const over = r.hg + r.ag > 2 ? 1 : 0;
  return {
    ll1x2: -Math.log(clip(p[o])),
    br1x2: ['h', 'd', 'a'].reduce((s, k) => s + (p[k] - (k === o ? 1 : 0)) ** 2, 0),
    llO25: -(over * Math.log(clip(p.o25)) + (1 - over) * Math.log(clip(1 - p.o25))),
    brO25: (p.o25 - over) ** 2,
  };
}
const METRICS = ['ll1x2', 'br1x2', 'llO25', 'brO25'];
function bootstrap(subset, arm, kind) {
  const clusters = new Map();
  for (const r of subset) {
    const key = r.competition + '|' + Math.floor(Date.parse(r.date) / 604800000);
    if (!clusters.has(key)) clusters.set(key, []);
    const a = scores(r, arm, kind), b = scores(r, BASE, 'ens');
    clusters.get(key).push(Object.fromEntries(METRICS.map(m => [m, a[m] - b[m]])));
  }
  const list = [...clusters.values()];
  let seed = 20261209; const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>>0) / 4294967296);
  const draws = Object.fromEntries(METRICS.map(m => [m, []]));
  for (let i = 0; i < 2000; i++) {
    const sum = Object.fromEntries(METRICS.map(m => [m, 0])); let n = 0;
    for (let j = 0; j < list.length; j++) for (const d of list[Math.floor(rand() * list.length)]) { for (const m of METRICS) sum[m] += d[m]; n++; }
    for (const m of METRICS) draws[m].push(sum[m] / n);
  }
  return Object.fromEntries(METRICS.map(m => { const d = draws[m].sort((x, y) => x - y); return [m, [d[49], d[1949]]]; }));
}
function group(subset) {
  const mean = (arm, kind) => { const s = subset.map(r => scores(r, arm, kind)); return Object.fromEntries(METRICS.map(m => [m, s.reduce((a, x) => a + x[m], 0) / s.length])); };
  const base = mean(BASE, 'ens');
  const out = { n: subset.length, weeks: new Set(subset.map(r => r.competition + '|' + Math.floor(Date.parse(r.date) / 604800000))).size, base, arms: {} };
  for (const [arm, kind] of VARIANTS) {
    if (arm === BASE) continue;
    const m = mean(arm, kind);
    out.arms[`${arm}${kind === 'dcOnly' ? '_dcOnly' : ''}`] = { delta: Object.fromEntries(METRICS.map(k => [k, m[k] - base[k]])),
      relPct: Object.fromEntries(METRICS.map(k => [k, 100 * (m[k] - base[k]) / base[k]])), ci95: bootstrap(subset, arm, kind) };
  }
  return out;
}
const leagues = [...new Set(rows.map(r => r.competition))];
const summary = { protocol: { base: 'full (true xG in fit, partner and context)', refit: 'weekly per league, min 300 prior matches, kickoff+2h availability',
  bootstrap: 'league-week clusters, 2000 replicates, seed 20261209, paired deltas vs full', probabilities: 'raw DC+Poisson-xG ensemble (no calibration, Platt or market blend)' },
  groups: {} };
summary.groups.ALL = group(rows);
for (const l of leagues) summary.groups[l] = group(rows.filter(r => r.competition === l));
fs.writeFileSync(process.argv[3], JSON.stringify(summary, null, 2));
const f = x => (x >= 0 ? '+' : '') + x.toFixed(4);
for (const [g, v] of Object.entries(summary.groups)) {
  console.log(`\n${g} n=${v.n} base ll1x2=${v.base.ll1x2.toFixed(4)} br1x2=${v.base.br1x2.toFixed(4)} llO25=${v.base.llO25.toFixed(4)} brO25=${v.base.brO25.toFixed(4)}`);
  for (const [a, d] of Object.entries(v.arms)) console.log(a.padEnd(18), METRICS.map(m => `${m} ${f(d.delta[m])} [${f(d.ci95[m][0])},${f(d.ci95[m][1])}]`).join('  '));
}
