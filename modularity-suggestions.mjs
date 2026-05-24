#!/usr/bin/env node
/**
 * modularity-suggestions.mjs
 *
 * Reads dep-graph-out/graph.json and suggests file moves to improve
 * modularity for clusters above the configured threshold.
 *
 * Usage:
 *   node scripts/modularity-suggestions.mjs [--graph ./dep-graph-out/graph.json] [--threshold 0.4] [--top 10]
 *
 * Config override (dep-graph.config.js):
 *   module.exports = { modularityThreshold: 0.4, ... }
 */

import { readFileSync } from 'fs';
import { resolve, join } from 'path';
import { createRequire } from 'module';

// ─── CLI args ─────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const getArg = (flag, def) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : def; };
const ROOT       = process.cwd();
const GRAPH_PATH = resolve(ROOT, getArg('--graph', './dep-graph-out/graph.json'));
const TOP_N      = parseInt(getArg('--top', '10'), 10);

// ─── Load config threshold ────────────────────────────────────────────────────
function loadThreshold() {
  const req = createRequire(import.meta.url);
  for (const p of [join(ROOT, 'dep-graph.config.js'), join(ROOT, 'dep-graph.config.mjs')]) {
    try {
      const result = req(p);
      if (!Array.isArray(result) && result.modularityThreshold != null)
        return result.modularityThreshold;
    } catch {}
  }
  return null;
}

const THRESHOLD = parseFloat(getArg('--threshold', loadThreshold() ?? '0.4'));

// ─── Load graph ───────────────────────────────────────────────────────────────
let graph;
try {
  graph = JSON.parse(readFileSync(GRAPH_PATH, 'utf8'));
} catch {
  console.error(`Cannot read graph: ${GRAPH_PATH}\nRun: node scripts/dep-graph.mjs first`);
  process.exit(1);
}

// ─── Build lookup structures ──────────────────────────────────────────────────
const clusterById = Object.fromEntries(graph.clusters.map(c => [c.id, c]));
const fileByPath  = Object.fromEntries(graph.files.map(f => [f.path, f]));

// external edges per file: { path → { targetCluster → count } }
const fileExternalOut = {};  // file imports something in another cluster
const fileExternalIn  = {};  // file is imported by something in another cluster

for (const e of graph.edges) {
  const sf = fileByPath[e.source];
  const tf = fileByPath[e.target];
  if (!sf || !tf) continue;
  if (sf.cluster === tf.cluster) continue; // internal — skip

  // source file has external outgoing edge to tf.cluster
  if (!fileExternalOut[e.source]) fileExternalOut[e.source] = {};
  fileExternalOut[e.source][tf.cluster] = (fileExternalOut[e.source][tf.cluster] ?? 0) + 1;

  // target file has external incoming edge from sf.cluster
  if (!fileExternalIn[e.target]) fileExternalIn[e.target] = {};
  fileExternalIn[e.target][sf.cluster] = (fileExternalIn[e.target][sf.cluster] ?? 0) + 1;
}

// ─── Score: for each file, find cluster it's most coupled to (external) ───────
function dominantExternalCluster(filePath, ownCluster) {
  const out = fileExternalOut[filePath] ?? {};
  const inn = fileExternalIn[filePath]  ?? {};
  const scores = {};
  for (const [c, n] of Object.entries(out)) { if (c !== ownCluster) scores[c] = (scores[c] ?? 0) + n * 2; } // outgoing weighted 2x (you depend on them)
  for (const [c, n] of Object.entries(inn)) { if (c !== ownCluster) scores[c] = (scores[c] ?? 0) + n;      }
  const best = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  return best ? { cluster: best[0], score: best[1] } : null;
}

// ─── Analyze bad clusters ─────────────────────────────────────────────────────
const badClusters = graph.clusters
  .filter(c => c.modularity > THRESHOLD)
  .sort((a, b) => b.modularity - a.modularity);

if (badClusters.length === 0) {
  console.log(`\nAll clusters are below modularity threshold ${THRESHOLD}. Nothing to suggest.\n`);
  process.exit(0);
}

// ─── ANSI helpers ─────────────────────────────────────────────────────────────
const c = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  red:    '\x1b[31m',
  yellow: '\x1b[33m',
  green:  '\x1b[32m',
  cyan:   '\x1b[36m',
  white:  '\x1b[97m',
  gray:   '\x1b[90m',
};

function modColor(m) {
  if (m >= 0.6) return c.red;
  if (m >= 0.35) return c.yellow;
  return c.green;
}

function bar(value, width = 16) {
  const filled = Math.round(value * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

// derive suggestion target path: replace source cluster prefix with dest cluster prefix
// e.g. components-v4/page/products/Foo.tsx → components-v4/page/category/Foo.tsx
function suggestTargetPath(filePath, srcCluster, destCluster) {
  if (filePath.startsWith(srcCluster + '/')) {
    const rel = filePath.slice(srcCluster.length + 1); // e.g. CustomSlider/Foo.tsx
    return `src/${destCluster}/${rel}`;
  }
  return `src/${destCluster}/${filePath.split('/').pop()}`;
}

console.log(`\n${c.bold}${'═'.repeat(76)}${c.reset}`);
console.log(`${c.bold}  Modularity Suggestions${c.reset}  ${c.dim}threshold: ${THRESHOLD}${c.reset}`);
console.log(`${c.dim}  ${GRAPH_PATH}${c.reset}`);
console.log(`${c.bold}${'═'.repeat(76)}${c.reset}\n`);
console.log(`${badClusters.length} cluster(s) above threshold M > ${THRESHOLD}\n`);

for (const cluster of badClusters) {
  const clusterFiles = graph.files.filter(f => f.cluster === cluster.id);
  const mc = modColor(cluster.modularity);

  console.log(`${c.bold}${'─'.repeat(76)}${c.reset}`);
  console.log(`${c.bold}  ${cluster.label}${c.reset}  ${c.gray}src/${cluster.id}${c.reset}`);
  console.log(`  M=${mc}${cluster.modularity}${c.reset} ${mc}${bar(cluster.modularity)}${c.reset}  coupling=${cluster.coupling}  cohesion=${cluster.cohesion}  files=${cluster.files}`);
  console.log();

  // For each file, check if it "belongs" more to another cluster
  const suggestions = [];
  for (const f of clusterFiles) {
    const dom = dominantExternalCluster(f.path, cluster.id);
    if (!dom) continue;

    const totalExternal = Object.values(fileExternalOut[f.path] ?? {}).reduce((s, n) => s + n, 0)
                        + Object.values(fileExternalIn[f.path]  ?? {}).reduce((s, n) => s + n, 0);
    const affinity = totalExternal === 0 ? 0 : +(dom.score / (dom.score + totalExternal - dom.score + 1)).toFixed(2);

    if (dom.score >= 2) {
      suggestions.push({ file: f.path, moveTo: dom.cluster, score: dom.score, affinity });
    }
  }

  suggestions.sort((a, b) => b.score - a.score);
  const shown = suggestions.slice(0, TOP_N);

  if (shown.length === 0) {
    console.log(`  ${c.dim}No strong move candidates (files are diffusely coupled)${c.reset}\n`);
    continue;
  }

  // Group by destination cluster
  const byDest = {};
  for (const s of shown) {
    if (!byDest[s.moveTo]) byDest[s.moveTo] = [];
    byDest[s.moveTo].push(s);
  }

  for (const [dest, files] of Object.entries(byDest)) {
    const destLabel = clusterById[dest]?.label ?? dest;
    for (const s of files) {
      const fromPath = `src/${s.file}`;
      const toPath   = suggestTargetPath(s.file, cluster.id, dest);
      const fileName = s.file.split('/').pop();
      const confidence = s.affinity >= 0.7 ? `${c.green}high` : s.affinity >= 0.4 ? `${c.yellow}medium` : `${c.gray}low`;
        const destFolder = `src/${dest}/`;
      console.log(`    ${c.white}${c.bold}file:${c.reset}   ${fromPath}`);
      console.log(`    ${c.gray}from:${c.reset}   ${cluster.label}`);
      console.log(`    ${c.cyan}to:${c.reset}     ${destLabel}  ${c.gray}${destFolder}${c.reset}`);
      console.log(`    ${c.dim}confidence: ${confidence}${c.reset}  score: ${s.score}`);
      console.log();
    }
  }
}

console.log(`${c.bold}${'═'.repeat(76)}${c.reset}`);
console.log(`${c.dim}  Tune: modularityThreshold in dep-graph.config.js  |  --threshold N  --top N${c.reset}`);
console.log(`${c.bold}${'═'.repeat(76)}${c.reset}\n`);
