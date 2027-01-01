#!/usr/bin/env node
// Fit the pricing-model ladder to the recorded market mids and print a report.
//   node scripts/calibrate.js [path/to/samples.jsonl] [--max-lead 6]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeatureBuilder, calibrate, LADDER_TEXT, describeSpec } from '../lib/pricing.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--')) || path.join(ROOT, 'data', 'samples.jsonl');
const maxLead = Number(args[args.indexOf('--max-lead') + 1]) || 6;

const samples = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).sort((a, b) => a.t - b.t);
const fb = new FeatureBuilder();
for (const s of samples) fb.push(s);
console.log(`${samples.length} samples, ${fb.feats.length} live seconds`);

const t0 = Date.now();
const cal = calibrate(fb, { maxLead });
console.log(`calibration took ${Date.now() - t0} ms`);
if (!cal.ok) { console.log(cal.reason); process.exit(0); }
console.log(`${cal.n} usable seconds in ${cal.windows} windows (train ${cal.trainWindows}, holdout ${cal.testWindows} = ${cal.testN} s)\n`);
const c = (v) => (v == null ? '   –  ' : `${(v * 100).toFixed(2).padStart(6)}`);
const pc = (v) => (v == null ? '  – ' : `${Math.round(v * 100).toString().padStart(3)}%`);
console.log('step                              | all: RMSE¢  bias¢ in-spr | min0-4 RMSE  in | final RMSE  in | holdout RMSE in-spr');
for (const r of cal.ladder) {
  const a = r.all, h = r.holdout;
  console.log(`${LADDER_TEXT[r.key].label.padEnd(34)}| ${c(a.all.rmse)} ${c(a.all.bias)} ${pc(a.all.inside)} | ${c(a[1].rmse)} ${pc(a[1].inside)} | ${c(a[2].rmse)} ${pc(a[2].inside)} | ${c(h?.all.rmse)} ${pc(h?.all.inside)}`);
  console.log(`   ${describeSpec(r.spec)}`);
}
