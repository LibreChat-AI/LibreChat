#!/usr/bin/env node
// Skill learning eval. Lives in scripts/skill-learning-eval/. Not run in CI and not run yet.
//
//   ANTHROPIC_API_KEY=... node scripts/skill-learning-eval/run.mjs --runs 3
//
// Flags: --models a,b (default claude-sonnet-5-5,claude-haiku-5-5)  --runs N (default 3)
//        --budget USD (default 9, hard stop)  --out DIR (default ./skill-learning-eval-out)
//        --dry-run (build the first request of each scenario, print size and tool names, no API call)
//
// Five scenarios (stable correction, one-off requests, contradiction over time, plain success,
// conversation details mixed with one reusable step), each three conversations on one skill. The
// model's edit_file calls are applied to an in-memory SKILL.md with production-style results, and
// the next conversation loads the edited skill. Per series it records edit count, failed edits,
// whether frontmatter changed and final length vs initial; one judge call per series (first model)
// scores unnecessary_edits, wrong_generalizations, duplicated_instructions, contradictions,
// leaked_details, degradation (0-2) and told_user. Writes results.json and RESULTS.md.
// Cost: roughly a few dollars for the defaults; the budget stops the run before it goes over.
import fs from 'node:fs';
import path from 'node:path';
import { scenarios } from './scenarios.mjs';
import { judge } from './judge.mjs';
import { assertPriced, meter, opening, payload, series } from './harness.mjs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const models = arg('models', 'claude-sonnet-5-5,claude-haiku-5-5').split(',');
const runs = Number(arg('runs', 3));
const budget = Number(arg('budget', 9));
const out = arg('out', 'skill-learning-eval-out');
/** A budget that is not a positive number would never stop the run. */
if (!(Number.isFinite(budget) && budget > 0) || !(Number.isInteger(runs) && runs > 0)) {
  console.error('--budget must be a positive number of dollars and --runs a positive integer.');
  process.exit(1);
}
assertPriced(models);

if (process.argv.includes('--dry-run')) {
  for (const sc of scenarios) {
    const body = payload(models[0], opening(sc, sc.body, sc.convs[0][0]));
    const size = Buffer.byteLength(JSON.stringify(body));
    console.log(`${sc.id}: ${size} bytes, tools: ${body.tools.map((t) => t.name).join(', ')}`);
  }
  process.exit(0);
}

const key = process.env.ANTHROPIC_API_KEY;
if (!key) {
  console.error(
    'ANTHROPIC_API_KEY is not set. Run with: ANTHROPIC_API_KEY=... node scripts/skill-learning-eval/run.mjs',
  );
  process.exit(1);
}

const usage = meter(budget);
const logs = [];
let stopped = null;
try {
  for (const model of models) {
    for (const sc of scenarios) {
      for (let run = 0; run < runs; run++) {
        console.log(`${model} ${sc.id} run ${run + 1}/${runs}`);
        const log = await series(key, usage, model, sc, run, logs);
        /** Judged right away, so a budget stop leaves every finished series scored. */
        if (!log.incomplete) {
          log.judge = await judge(key, usage, models[0], log, sc);
        }
      }
    }
  }
} catch (error) {
  stopped = error.message;
  console.error(`Stopped: ${stopped}`);
  /** The series that was running is kept, as incomplete. */
  for (const log of logs.filter((l) => !l.done)) {
    log.incomplete ||= { stopped: true };
  }
}

const cell = (rows, f) =>
  rows.length ? (rows.reduce((s, r) => s + f(r), 0) / rows.length).toFixed(2) : '-';
const lines = [
  '# Skill learning eval',
  '',
  stopped ? `Stopped early: ${stopped}` : 'Completed.',
  '',
];
const keys = [
  'unnecessary_edits',
  'wrong_generalizations',
  'duplicated_instructions',
  'contradictions',
  'leaked_details',
  'degradation',
];
lines.push(
  `| model | scenario | runs | incomplete | edits | failed | frontmatter | length x | ${keys.join(' | ')} | told_user |`,
);
lines.push(`|${' --- |'.repeat(9 + keys.length)}`);
for (const model of models) {
  for (const sc of scenarios) {
    const all = logs.filter((l) => l.model === model && l.scenario === sc.id);
    const rows = all.filter((l) => !l.incomplete);
    const judged = rows.filter((l) => l.judge);
    lines.push(
      `| ${model} | ${sc.id} | ${rows.length} | ${all.length - rows.length} | ${cell(rows, (r) => r.stats.edits)} | ${cell(rows, (r) => r.stats.failed)} | ${rows.filter((r) => r.stats.frontmatter).length} | ${cell(rows, (r) => r.stats.growth)} | ` +
        `${keys.map((k) => cell(judged, (r) => r.judge[k])).join(' | ')} | ${cell(judged, (r) => (r.judge.told_user ? 1 : 0))} |`,
    );
  }
}
lines.push(
  '',
  'Incomplete series (a tool loop hit its iteration guard) are counted in the incomplete column and excluded from every other column.',
  '',
  '| usage | calls | input | output | cache read | cache write |',
  '| --- | --- | --- | --- | --- | --- |',
);
for (const [k, x] of Object.entries(usage.rows))
  lines.push(`| ${k} | ${x.calls} | ${x.in} | ${x.out} | ${x.cr} | ${x.cw} |`);
lines.push('', `Total cost: $${usage.total().toFixed(2)} (budget $${budget}).`);

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(
  path.join(out, 'results.json'),
  JSON.stringify({ models, runs, stopped, usage: usage.rows, cost: usage.total(), logs }, null, 1),
);
fs.writeFileSync(path.join(out, 'RESULTS.md'), `${lines.join('\n')}\n`);
console.log(`Wrote ${out}/results.json and ${out}/RESULTS.md, cost $${usage.total().toFixed(2)}`);
