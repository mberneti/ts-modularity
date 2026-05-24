#!/usr/bin/env node
/**
 * Dependency Graph Generator
 *
 * Usage:
 *   node scripts/dep-graph.mjs [--src ./src] [--out ./dep-graph-out] [--depth 1]
 *
 * Output:
 *   dep-graph-out/graph.json   — nodes (files/folders) + edges (imports)
 *   dep-graph-out/index.html   — interactive visualization (matrix + dag + force)
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "fs";
import { resolve, relative, dirname, join, basename } from "path";
import { createRequire } from "module";

// ─── CLI args ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const getArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : def;
};
const ROOT = process.cwd();
const SRC_DIR = resolve(ROOT, getArg("--src", "./src"));
const OUT_DIR = resolve(ROOT, getArg("--out", "./dep-graph-out"));
const CLUSTER_DEPTH = parseInt(getArg("--depth", "1"), 10);

// ─── Module config ────────────────────────────────────────────────────────────
// Reads dep-graph.config.js (or .mjs) from project root.
// Each rule is a glob-like string relative to src/:
//   'api/*'          → each direct child of src/api/ becomes its own cluster
//   'components-v2'  → src/components-v2/ is one cluster (leaf)
//   'components-v2/' → same as above (trailing slash allowed)
// Rules are matched in order; first match wins. Falls back to --depth if no match.
function loadModuleConfig() {
  const req = createRequire(import.meta.url);
  const candidates = [
    join(ROOT, "dep-graph.config.js"),
    join(ROOT, "dep-graph.config.mjs"),
  ];
  for (const p of candidates) {
    try {
      statSync(p);
      const result = req(p);
      // support both `module.exports = [...]` and `module.exports = { modules: [...], excludeOther: bool }`
      const rules = Array.isArray(result)
        ? result
        : (result.modules ?? result.rules ?? null);
      const excludeOther = Array.isArray(result)
        ? false
        : (result.excludeOther ?? false);
      if (Array.isArray(rules) && rules.length > 0)
        return { rules, excludeOther };
    } catch (e) {
      console.warn(`dep-graph.config load error: ${e.message}`);
    }
  }
  return null;
}

// Compiled rule: { prefix: string, glob: bool }
// prefix = the folder path relative to SRC_DIR (no trailing slash)
// glob = true means split by next path segment after prefix
function compileRules(rules) {
  return rules.map((r) => {
    const norm = r.replace(/\\/g, "/").replace(/\/+$/, ""); // strip trailing slashes
    if (norm.endsWith("/*")) {
      return { prefix: norm.slice(0, -2), glob: true };
    }
    return { prefix: norm, glob: false };
  });
}

// Resolve cluster key for a file using compiled rules.
// Returns { id, label } — id is the full path (unique), label is the short display name.
function clusterKeyFromRules(compiledRules, relFromSrc) {
  for (const rule of compiledRules) {
    const prefix = rule.prefix;
    if (rule.glob) {
      if (relFromSrc.startsWith(prefix + "/")) {
        const rest = relFromSrc.slice(prefix.length + 1);
        const parts = rest.split("/");
        if (parts.length === 1) return null; // root-level files inside prefix are not their own cluster
        const child = parts[0];
        return { id: prefix + "/" + child, label: child }; // label = just the child name
      }
    } else {
      if (
        relFromSrc === prefix ||
        relFromSrc.startsWith(prefix + "/") ||
        relFromSrc.startsWith(prefix + ".")
      ) {
        return { id: prefix, label: prefix.split("/").pop() };
      }
    }
  }
  return null; // no rule matched
}

const moduleConfig = loadModuleConfig();
const rawModuleRules = moduleConfig?.rules ?? null;
const compiledRules = rawModuleRules ? compileRules(rawModuleRules) : null;
const EXCLUDE_OTHER = moduleConfig?.excludeOther ?? false;
if (compiledRules) {
  console.log(
    `Module config: ${rawModuleRules.length} rules loaded${EXCLUDE_OTHER ? ", excludeOther=true" : ""}`,
  );
}

// ─── Alias map from tsconfig ─────────────────────────────────────────────────
function loadAliases() {
  const tsconfigPath = join(ROOT, "tsconfig.json");
  try {
    const raw = readFileSync(tsconfigPath, "utf8")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/,\s*([}\]])/g, "$1");
    const tsconfig = JSON.parse(raw);
    const paths = tsconfig.compilerOptions?.paths ?? {};
    const aliases = {};
    for (const [alias, targets] of Object.entries(paths)) {
      const clean = alias.replace("/*", "");
      const target = (targets[0] ?? "").replace("/*", "").replace("./", "");
      aliases[clean] = join(ROOT, target);
    }
    return aliases;
  } catch {
    return {};
  }
}

// ─── File collection ─────────────────────────────────────────────────────────
function collectFiles(dir) {
  const results = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts"))
        results.push(full);
    }
  };
  walk(dir);
  return results;
}

// ─── Import extraction ────────────────────────────────────────────────────────
const IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function extractImports(code) {
  const imports = new Set();
  for (const re of [IMPORT_RE, DYNAMIC_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code)) !== null) imports.add(m[1]);
  }
  return [...imports];
}

// ─── Resolve import to abs path ───────────────────────────────────────────────
const EXTS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

function resolveImport(importPath, fromFile, aliases) {
  if (importPath.startsWith(".")) {
    const base = join(dirname(fromFile), importPath);
    if (/\.(ts|tsx|js|jsx)$/.test(importPath)) {
      try {
        statSync(base);
        return base;
      } catch {
        return null;
      }
    }
    for (const ext of EXTS) {
      try {
        statSync(base + ext);
        return base + ext;
      } catch {}
    }
    return null;
  }
  for (const [alias, aliasRoot] of Object.entries(aliases)) {
    if (importPath === alias || importPath.startsWith(alias + "/")) {
      const rest = importPath.slice(alias.length).replace(/^\//, "");
      const base = join(aliasRoot, rest);
      if (/\.(ts|tsx|js|jsx)$/.test(rest)) {
        try {
          statSync(base);
          return base;
        } catch {
          return null;
        }
      }
      for (const ext of EXTS) {
        try {
          statSync(base + ext);
          return base + ext;
        } catch {}
      }
      return null;
    }
  }
  return null;
}

// ─── Cluster key ─────────────────────────────────────────────────────────────
// Returns { id, label } — id is unique full path, label is short display name.
// Returns null when the file falls into <other> and excludeOther is enabled.
function clusterKey(absPath, depth) {
  const rel = relative(SRC_DIR, absPath);
  if (compiledRules) {
    const fromRules = clusterKeyFromRules(compiledRules, rel);
    if (fromRules) return fromRules;
    if (EXCLUDE_OTHER) return null;
    return { id: "<other>", label: "<other>" };
  }
  const id = rel.split("/").slice(0, depth).join("/") || "<root>";
  return { id, label: id.split("/").pop() || id };
}

// ─── Build graph ──────────────────────────────────────────────────────────────
console.log(`Scanning ${SRC_DIR} ...`);
const aliases = loadAliases();
const files = collectFiles(SRC_DIR);
console.log(`Found ${files.length} TS/TSX files`);

const fileSet = new Set(files);
const nodeMap = new Map();
const edges = [];

for (const f of files) {
  const rel = relative(SRC_DIR, f);
  const ck = clusterKey(f, CLUSTER_DEPTH);
  if (!ck) continue; // excluded (falls into <other> with excludeOther=true)
  nodeMap.set(f, {
    id: rel,
    label: basename(f),
    path: rel,
    cluster: ck.id,
    clusterLabel: ck.label,
    imports: 0,
    importedBy: 0,
  });
}

const edgeSet = new Set();
for (const f of files) {
  if (!nodeMap.has(f)) continue; // skip excluded files
  let code;
  try {
    code = readFileSync(f, "utf8");
  } catch {
    continue;
  }
  for (const imp of extractImports(code)) {
    const resolved = resolveImport(imp, f, aliases);
    if (!resolved || !fileSet.has(resolved) || resolved === f) continue;
    if (!nodeMap.has(resolved)) continue; // skip edges to excluded files
    const key = `${relative(SRC_DIR, f)}→${relative(SRC_DIR, resolved)}`;
    if (edgeSet.has(key)) continue;
    edgeSet.add(key);
    edges.push({
      source: relative(SRC_DIR, f),
      target: relative(SRC_DIR, resolved),
    });
    nodeMap.get(f).imports++;
    nodeMap.get(resolved).importedBy++;
  }
}

// ─── Cluster graph ────────────────────────────────────────────────────────────
const clusterNodes = new Map();
for (const node of nodeMap.values()) {
  if (!clusterNodes.has(node.cluster))
    clusterNodes.set(node.cluster, {
      id: node.cluster,
      label: node.clusterLabel,
      files: 0,
      outEdges: 0,
      inEdges: 0,
      internalEdges: 0,
    });
  clusterNodes.get(node.cluster).files++;
}

const clusterEdges = new Map();
for (const e of edges) {
  const sc = nodeMap.get(join(SRC_DIR, e.source))?.cluster;
  const tc = nodeMap.get(join(SRC_DIR, e.target))?.cluster;
  if (!sc || !tc) continue;
  if (sc === tc) {
    // internal edge — contributes to cohesion
    clusterNodes.get(sc).internalEdges++;
    continue;
  }
  const key = `${sc}→${tc}`;
  clusterEdges.set(key, (clusterEdges.get(key) ?? 0) + 1);
}

for (const [key, count] of clusterEdges) {
  const [src, tgt] = key.split("→");
  clusterNodes.get(src).outEdges += count;
  clusterNodes.get(tgt).inEdges += count;
}

for (const cn of clusterNodes.values()) {
  // coupling  = external edges (cross-boundary)
  // cohesion  = internal edges (within cluster)
  // modularity = coupling / (coupling + cohesion)  — 0=cohesive, 1=coupled
  const coupling = cn.outEdges + cn.inEdges;
  const cohesion = cn.internalEdges;
  cn.modularity =
    coupling + cohesion === 0
      ? 0
      : +(coupling / (coupling + cohesion)).toFixed(3);
  cn.coupling = coupling;
  cn.cohesion = cohesion;
}

// ─── JSON output ──────────────────────────────────────────────────────────────
mkdirSync(OUT_DIR, { recursive: true });

const graph = {
  meta: {
    generated: new Date().toISOString(),
    srcDir: relative(ROOT, SRC_DIR),
    totalFiles: files.length,
    totalEdges: edges.length,
    totalClusters: clusterNodes.size,
    clusterDepth: CLUSTER_DEPTH,
  },
  clusters: [...clusterNodes.values()].sort((a, b) => b.files - a.files),
  clusterEdges: [...clusterEdges.entries()]
    .map(([key, weight]) => {
      const [source, target] = key.split("→");
      return { source, target, weight };
    })
    .sort((a, b) => b.weight - a.weight),
  files: [...nodeMap.values()].sort((a, b) => b.importedBy - a.importedBy),
  edges,
};

writeFileSync(join(OUT_DIR, "graph.json"), JSON.stringify(graph, null, 2));
console.log(
  `Wrote graph.json  (${graph.clusters.length} clusters, ${graph.files.length} files, ${graph.edges.length} edges)`,
);

// ─── HTML visualization ───────────────────────────────────────────────────────
const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>Typescript Modularity — ${relative(ROOT, SRC_DIR)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{
  --bg:#0d0f18;--surface:#131620;--surface2:#1a1d2e;--border:#252840;
  --text:#e2e8f0;--muted:#5a6480;--accent:#7c6af7;--accent2:#34d399;
  --danger:#f87171;--warn:#fbbf24;
  --r:6px;
}
body{font-family:'Inter',system-ui,sans-serif;background:var(--bg);color:var(--text);
  display:flex;flex-direction:column;height:100vh;overflow:hidden;font-size:13px}

/* ── Header ── */
#hdr{
  padding:0 16px;height:44px;background:var(--surface);
  border-bottom:1px solid var(--border);
  display:flex;align-items:center;gap:12px;flex-shrink:0;
  box-shadow:0 1px 0 rgba(0,0,0,.4);
}
#hdr-title{font-size:13px;font-weight:600;color:var(--accent);letter-spacing:.3px}
#hdr-meta{font-size:11px;color:var(--muted)}
#hdr-right{margin-left:auto;display:flex;align-items:center;gap:6px}


/* ── Layout ── */
#shell{display:flex;flex:1;overflow:hidden}
#canvas-wrap{flex:1;position:relative;overflow:hidden;background:var(--bg)}
svg{width:100%;height:100%}

/* ── Sidebar ── */
#sidebar{
  width:260px;background:var(--surface);border-left:1px solid var(--border);
  display:flex;flex-direction:column;flex-shrink:0;
}
#sb-head{
  padding:10px 12px 8px;border-bottom:1px solid var(--border);
  font-size:10px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.8px;
}
#sb-body{flex:1;overflow-y:auto}
#sb-body::-webkit-scrollbar{width:4px}
#sb-body::-webkit-scrollbar-track{background:transparent}
#sb-body::-webkit-scrollbar-thumb{background:var(--border);border-radius:2px}

.ci{padding:8px 12px;border-bottom:1px solid var(--border);cursor:pointer;transition:background .1s}
.ci:hover{background:var(--surface2)}
.ci.sel{background:#1e1a3a}
.ci-name{font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ci-stats{display:flex;gap:6px;margin-top:3px}
.pill{
  font-size:9px;padding:1px 5px;border-radius:10px;
  background:var(--surface2);color:var(--muted);border:1px solid var(--border);
}
.pill.hi{color:var(--accent);border-color:var(--accent)}
.ibar{height:2px;background:var(--border);border-radius:1px;margin-top:5px;overflow:hidden}
.ifill{height:100%;border-radius:1px;transition:width .3s}

/* ── Controls ── */
.ctrl-group{display:flex;gap:4px;align-items:center}
.ctrl-label{font-size:10px;color:var(--muted);white-space:nowrap}
.btn{
  background:var(--surface2);color:var(--text);border:1px solid var(--border);
  border-radius:4px;padding:3px 10px;font-size:11px;cursor:pointer;
  transition:background .12s,border-color .12s;white-space:nowrap;
}
.btn:hover{background:var(--border)}
.btn.on{background:#2d1f6e;border-color:var(--accent);color:var(--accent)}
select.sel{
  background:var(--surface2);color:var(--text);border:1px solid var(--border);
  border-radius:4px;padding:3px 6px;font-size:11px;
}

/* ── Tooltip ── */
#tip{
  position:fixed;background:var(--surface);border:1px solid var(--border);
  border-radius:var(--r);padding:10px 14px;font-size:11px;
  pointer-events:none;opacity:0;transition:opacity .12s;
  max-width:300px;z-index:200;box-shadow:0 8px 24px rgba(0,0,0,.5);
}
.tip-title{font-weight:600;color:var(--accent);margin-bottom:6px;font-size:12px}
.tip-row{color:var(--muted);line-height:1.7;display:flex;justify-content:space-between;gap:16px}
.tip-val{color:var(--text);font-weight:500}

/* ── Graph elements ── */
.node-rect{rx:8;cursor:pointer;transition:filter .15s}
.node-rect:hover{filter:brightness(1.3)}
.node-label{font-size:11px;font-weight:600;fill:#e2e8f0;pointer-events:none;dominant-baseline:middle;text-anchor:middle}
.node-sub{font-size:9px;fill:#718096;pointer-events:none;dominant-baseline:middle;text-anchor:middle}
.edge-path{fill:none;stroke-opacity:.6;marker-end:url(#arr)}
.edge-path:hover{stroke-opacity:1}
.dimmed{opacity:.05!important}
.grid-cell{cursor:pointer;rx:2}
.grid-cell:hover{filter:brightness(1.5)}

/* ── Matrix ── */
#matrix-wrap{
  flex:1;overflow:auto;display:flex;align-items:flex-start;
  justify-content:flex-start;padding:20px;
}
#matrix-wrap::-webkit-scrollbar{width:6px;height:6px}
#matrix-wrap::-webkit-scrollbar-track{background:transparent}
#matrix-wrap::-webkit-scrollbar-thumb{background:var(--border);border-radius:3px}
</style>
</head>
<body>

<div id="hdr">
  <div id="hdr-title">Typescript Modularity</div>
  <div id="hdr-meta" id="meta">—</div>
  <div id="hdr-right">
    <div class="ctrl-group" id="dag-controls" style="display:none">
      <span class="ctrl-label">Sort</span>
      <select class="sel" id="sort-sel" onchange="draw()">
        <option value="modularity">Modularity</option>
        <option value="files">File count</option>
        <option value="inEdges">In-deps</option>
        <option value="alpha">Name</option>
      </select>
    </div>
    <div class="ctrl-group">
      <span class="ctrl-label">View</span>
      <select class="sel" id="view-sel" onchange="switchTab(this.value)">
        <option value="dag">DAG Layout</option>
        <option value="force">Force Graph</option>
        <option value="matrix">Coupling Matrix</option>
        <option value="chord" selected>Chord</option>
      </select>
    </div>
  </div>
</div>

<div id="shell">
  <div id="canvas-wrap">
    <svg id="svg"></svg>
    <div id="matrix-wrap" style="display:none"></div>
  </div>
  <div id="sidebar">
    <div id="sb-head">Clusters <span id="cluster-count" style="color:var(--accent)"></span></div>
    <div id="sb-body"></div>
  </div>
</div>
<div id="tip"></div>

<script>
const G = ${JSON.stringify(graph)};
</script>
<script src="https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js"></script>
<script>
// ── State ──────────────────────────────────────────────────────────────────
let tab = 'chord';
let sel = null;
let sim = null;
let drawEpoch = 0;

// ── Colors ─────────────────────────────────────────────────────────────────
const PALETTE = [
  '#7c6af7','#34d399','#f87171','#fbbf24','#60a5fa',
  '#f472b6','#a78bfa','#2dd4bf','#fb923c','#94a3b8',
  '#c084fc','#4ade80','#38bdf8','#e879f9','#facc15',
  '#6ee7b7','#93c5fd','#fda4af','#d8b4fe','#86efac',
  '#7dd3fc','#fcd34d','#a5b4fc','#6d28d9','#047857',
  '#b45309','#1e40af',
];
const clusterColor = (id) => PALETTE[Math.abs([...id].reduce((a,c)=>a*31+c.charCodeAt(0),0)) % PALETTE.length];

function modularColor(v) {
  if (v < 0.33) return '#34d399';
  if (v < 0.66) return '#fbbf24';
  return '#f87171';
}

// ── Regroup by depth ────────────────────────────────────────────────────────
// Uses f.cluster (config-resolved) as base; depth only collapses fallback clusters further.
// clusters and edges are baked in graph.json — just use them directly
function regroup() {
  return {
    clusters:     G.clusters,
    clusterEdges: G.clusterEdges,
  };
}

// ── Tab lifecycle ────────────────────────────────────────────────────────────
function destroyTab() {
  if (sim) { sim.stop(); sim = null; }
  const svg = d3.select('#svg');
  svg.selectAll('*').remove();
  svg.attr('viewBox', null);
  svg.on('.zoom', null);
  document.getElementById('svg').style.display = 'block';
  document.getElementById('canvas-wrap').style.overflow = 'hidden';
  const wrap = document.getElementById('matrix-wrap');
  wrap.style.display = 'none';
  wrap.innerHTML = '';
  hideTip();
}

// ── Tab switch ──────────────────────────────────────────────────────────────
function switchTab(t) {
  if (t === tab) return;
  destroyTab();
  tab = t;
  document.getElementById('view-sel').value = t;
  document.getElementById('dag-controls').style.display = t === 'dag' ? 'flex' : 'none';
  draw();
}


// ── Sidebar ─────────────────────────────────────────────────────────────────
function renderSidebar(clusters) {
  const body = document.getElementById('sb-body');
  document.getElementById('cluster-count').textContent = clusters.length;
  body.innerHTML = '';
  const sorted = [...clusters].sort((a, b) => b.files - a.files);
  for (const c of sorted) {
    const div = document.createElement('div');
    div.className = 'ci' + (c.id === sel ? ' sel' : '');
    const col = clusterColor(c.id);
    const icol = modularColor(c.modularity);
    div.innerHTML =
      '<div style="display:flex;align-items:center;gap:6px">' +
        '<div style="width:8px;height:8px;border-radius:2px;flex-shrink:0;background:' + col + '"></div>' +
        '<div class="ci-name" title="' + c.id + '">' + (c.label ?? c.id) + '</div>' +
      '</div>' +
      '<div class="ci-stats">' +
        '<span class="pill hi">' + c.files + ' files</span>' +
        '<span class="pill">↑' + c.outEdges + ' ↓' + c.inEdges + '</span>' +
        '<span class="pill" style="color:' + icol + ';border-color:' + icol + '">M=' + c.modularity + '</span>' +
      '</div>' +
      '<div class="ibar"><div class="ifill" style="width:' + (c.modularity * 100) + '%;background:' + icol + '"></div></div>';
    div.addEventListener('click', () => {
      sel = sel === c.id ? null : c.id;
      highlight(sel);
      renderSidebar(clusters);
    });
    body.appendChild(div);
  }
}

function highlight(id) {
  if (!id) { d3.selectAll('.node,.edge-path,.chord-arc,.chord-ribbon').classed('dimmed', false); return; }
  d3.selectAll('.node').classed('dimmed', d => d.id !== id);
  d3.selectAll('.edge-path').classed('dimmed', d => {
    const s = typeof d.source === 'object' ? d.source.id : d.source;
    const t = typeof d.target === 'object' ? d.target.id : d.target;
    return s !== id && t !== id;
  });
}

// ── Tooltip ─────────────────────────────────────────────────────────────────
const tip = document.getElementById('tip');
function showTip(e, d, type) {
  let html = '';
  if (type === 'cluster') {
    html = '<div class="tip-title">' + (d.label ?? d.id) + '</div>' +
      row('Path', d.id) + row('Files', d.files) +
      row('Out-deps', d.outEdges) + row('In-deps', d.inEdges) +
      row('Coupling (ext)', d.coupling ?? d.outEdges + d.inEdges) +
      row('Cohesion (int)', d.cohesion ?? d.internalEdges ?? '—') +
      row('Modularity', d.modularity + ' (0=cohesive, 1=coupled)');
  } else {
    html = '<div class="tip-title">' + d.label + '</div>' +
      row('Path', d.path) + row('Imports', d.imports) + row('Imported by', d.importedBy) +
      row('Cluster', d.cluster);
  }
  tip.innerHTML = html;
  tip.style.opacity = 1;
  moveTip(e);
}
function row(k, v) { return '<div class="tip-row"><span>' + k + '</span><span class="tip-val">' + v + '</span></div>'; }
function moveTip(e) { tip.style.left = (e.clientX + 14) + 'px'; tip.style.top = (e.clientY - 10) + 'px'; }
function hideTip() { tip.style.opacity = 0; }

// ── Main draw dispatcher ─────────────────────────────────────────────────────
function draw() {
  destroyTab();
  const epoch = ++drawEpoch;
  const svg = d3.select('#svg');

  const { clusters, clusterEdges } = regroup();
  renderSidebar(clusters);
  document.getElementById('hdr-meta').textContent =
    clusters.length + ' clusters · ' + clusterEdges.length + ' inter-deps · ' + G.meta.totalFiles + ' files · ' + G.meta.totalEdges + ' edges';

  if      (tab === 'dag')    drawDAG(svg, clusters, clusterEdges, epoch);
  else if (tab === 'force')  drawForce(svg, clusters, clusterEdges, epoch);
  else if (tab === 'matrix') drawMatrix(clusters, clusterEdges);
  else if (tab === 'chord')  drawChord(svg, clusters, clusterEdges);
}

// ── Fit-to-view helper ───────────────────────────────────────────────────────
function fitView(svg, g, zoom, W, H, epoch) {
  if (epoch !== undefined && epoch !== drawEpoch) return;
  try {
    const bb = g.node().getBBox();
    if (!bb || bb.width === 0) return;
    const pad = 48;
    const scale = Math.min((W - pad * 2) / bb.width, (H - pad * 2) / bb.height, 2) * 0.95;
    const tx = W / 2 - (bb.x + bb.width  / 2) * scale;
    const ty = H / 2 - (bb.y + bb.height / 2) * scale;
    svg.transition().duration(400)
      .call(zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(scale));
  } catch {}
}

// ══════════════════════════════════════════════════════════════════════════════
// DAG — layered top-down, orthogonal elbow routing
// ══════════════════════════════════════════════════════════════════════════════
function drawDAG(svg, clusters, clusterEdges, epoch) {
  const W = document.getElementById('canvas-wrap').clientWidth;
  const H = document.getElementById('canvas-wrap').clientHeight;

  // Sort order
  const sortKey = document.getElementById('sort-sel').value;
  const sortedC = [...clusters].sort((a, b) => {
    if (sortKey === 'modularity') return b.modularity - a.modularity;
    if (sortKey === 'files')       return b.files - a.files;
    if (sortKey === 'inEdges')     return b.inEdges - a.inEdges;
    return a.id.localeCompare(b.id);
  });

  // ── Layered layout (Sugiyama-lite) ────────────────────────────────────────
  const edgeMap = {}; // id -> Set<id>  (outgoing)
  const inMap   = {}; // id -> Set<id>  (incoming)
  for (const c of clusters) { edgeMap[c.id] = new Set(); inMap[c.id] = new Set(); }
  for (const e of clusterEdges) {
    edgeMap[e.source]?.add(e.target);
    inMap[e.target]?.add(e.source);
  }

  // Layer by modularity bucket — works regardless of cycles.
  // M=0 (cohesive, many dependents) → bottom layer. M=1 (coupled, few dependents) → top.
  // 5 buckets: [0,0.2) [0.2,0.4) [0.4,0.6) [0.6,0.8) [0.8,1]
  // Sort within each bucket by inEdges desc so heavily-used nodes spread evenly.
  const NUM_BUCKETS = 5;
  const byLayer = {};
  for (let i = 0; i < NUM_BUCKETS; i++) byLayer[i] = [];
  for (const c of clusters) {
    const bucket = Math.min(NUM_BUCKETS - 1, Math.floor(c.modularity * NUM_BUCKETS));
    byLayer[bucket].push(c);
  }
  // Sort each bucket so nodes with more connections come first (better edge routing)
  for (const b of Object.values(byLayer)) b.sort((a, b) => b.inEdges - a.inEdges);
  const layerKeys = Object.keys(byLayer).map(Number).sort((a, b) => a - b);
  const numLayers = layerKeys.length;

  // Node dimensions
  const NW = 140, NH = 44, HGAP = 24, VGAP = 72;
  // Wrap rows so no single row exceeds ~70% of viewport width
  const MAX_PER_ROW = Math.max(4, Math.floor((W * 0.88) / (NW + HGAP)));

  // Position nodes — wrap long rows
  const pos = {}; // id → {x, y, w, h}
  let rowOffset = 0; // running y-row index across all layers
  layerKeys.forEach((lk) => {
    const row = byLayer[lk];
    // split into chunks of MAX_PER_ROW
    for (let chunk = 0; chunk < row.length; chunk += MAX_PER_ROW) {
      const slice = row.slice(chunk, chunk + MAX_PER_ROW);
      const rowW = slice.length * NW + (slice.length - 1) * HGAP;
      const startX = -rowW / 2;
      slice.forEach((c, ci) => {
        pos[c.id] = {
          x: startX + ci * (NW + HGAP),
          y: rowOffset * (NH + VGAP),
          w: NW, h: NH,
        };
      });
      rowOffset++;
    }
  });

  // Canvas extents
  const xs = Object.values(pos).map(p => p.x);
  const ys = Object.values(pos).map(p => p.y);
  const minX = Math.min(...xs) - 60, maxX = Math.max(...xs) + NW + 60;
  const minY = Math.min(...ys) - 60, maxY = Math.max(...ys) + NH + 60;
  const cW = maxX - minX, cH = maxY - minY;

  // g must exist before zoom fires
  const defs = svg.append('defs');
  const g = svg.append('g');

  // Zoom — fit-to-view runs after nodes are painted
  const zoom = d3.zoom().scaleExtent([0.08, 4]).on('zoom', e => g.attr('transform', e.transform));
  svg.call(zoom);
  defs.append('marker').attr('id', 'arr').attr('viewBox', '0 -4 8 8')
    .attr('refX', 8).attr('refY', 0).attr('markerWidth', 6).attr('markerHeight', 6)
    .attr('orient', 'auto').append('path').attr('d', 'M0,-4L8,0L0,4').attr('fill', '#5a6480');

  // Cluster id → color map
  const cmap = {};
  for (const c of clusters) cmap[c.id] = clusterColor(c.id);

  // ── Edges (orthogonal elbow paths) ────────────────────────────────────────
  const edgeG = g.append('g').attr('class', 'edges');
  const weightMap = {};
  for (const e of clusterEdges) weightMap[e.source + '→' + e.target] = e.weight;
  const maxW = Math.max(...clusterEdges.map(e => e.weight), 1);

  edgeG.selectAll('path')
    .data(clusterEdges.filter(e => pos[e.source] && pos[e.target]))
    .join('path')
    .attr('class', 'edge-path')
    .attr('data-src', d => d.source)
    .attr('data-tgt', d => d.target)
    .attr('stroke', d => cmap[d.source] + 'bb')
    .attr('stroke-width', d => 1 + (d.weight / maxW) * 4)
    .attr('d', d => {
      const s = pos[d.source], t = pos[d.target];
      const sx = s.x + s.w / 2, sy = s.y + s.h;
      const tx = t.x + t.w / 2, ty = t.y;
      // orthogonal elbow: down from source, horizontal, up to target
      const my = (sy + ty) / 2;
      if (Math.abs(sx - tx) < 4) {
        return 'M' + sx + ',' + sy + ' L' + tx + ',' + ty;
      }
      return 'M' + sx + ',' + sy +
             ' L' + sx + ',' + my +
             ' L' + tx + ',' + my +
             ' L' + tx + ',' + ty;
    })
    .on('mouseover', (e, d) => {
      const w = weightMap[d.source + '→' + d.target] ?? d.weight;
      tip.innerHTML = '<div class="tip-title">' + d.source + ' → ' + d.target + '</div>' +
        row('Import count', w);
      tip.style.opacity = 1; moveTip(e);
    })
    .on('mousemove', moveTip)
    .on('mouseout', hideTip);

  // ── Nodes ─────────────────────────────────────────────────────────────────
  const clusterById = Object.fromEntries(clusters.map(c => [c.id, c]));
  const nodeG = g.append('g').attr('class', 'nodes');

  const nodeGroups = nodeG.selectAll('g')
    .data(clusters.filter(c => pos[c.id]))
    .join('g')
    .attr('class', 'node')
    .attr('transform', d => 'translate(' + pos[d.id].x + ',' + pos[d.id].y + ')')
    .style('cursor', 'pointer')
    .on('mouseover', (e, d) => showTip(e, d, 'cluster'))
    .on('mousemove', moveTip)
    .on('mouseout', hideTip)
    .on('click', (e, d) => {
      sel = sel === d.id ? null : d.id;
      highlight(sel);
      renderSidebar(clusters);
    });

  nodeGroups.append('rect')
    .attr('class', 'node-rect')
    .attr('width', NW).attr('height', NH)
    .attr('rx', 8)
    .attr('fill', d => cmap[d.id] + '22')
    .attr('stroke', d => cmap[d.id])
    .attr('stroke-width', 1.5);

  // Instability bar at bottom of node
  nodeGroups.append('rect')
    .attr('y', NH - 4).attr('height', 4).attr('width', 0).attr('rx', 2)
    .attr('fill', d => modularColor(d.modularity))
    .transition().duration(500)
    .attr('width', d => NW * d.modularity);

  nodeGroups.append('text')
    .attr('class', 'node-label')
    .attr('x', NW / 2).attr('y', NH / 2 - 5)
    .text(d => { const lbl = d.label ?? d.id; return lbl.length > 16 ? lbl.slice(0, 14) + '…' : lbl; });

  nodeGroups.append('text')
    .attr('class', 'node-sub')
    .attr('x', NW / 2).attr('y', NH / 2 + 8)
    .attr('fill', '#5a6480')
    .text(d => d.files + ' files · M=' + d.modularity);

  requestAnimationFrame(() => fitView(svg, g, zoom, W, H, epoch));
}

// ══════════════════════════════════════════════════════════════════════════════
// FORCE — cluster bubbles with strong group repulsion, curved edges
// ══════════════════════════════════════════════════════════════════════════════
function drawForce(svg, clusters, clusterEdges, epoch) {
  const W = document.getElementById('canvas-wrap').clientWidth;
  const H = document.getElementById('canvas-wrap').clientHeight;

  const zoom = d3.zoom().scaleExtent([0.1, 6]).on('zoom', e => g.attr('transform', e.transform));
  svg.call(zoom);
  const g = svg.append('g');

  const defs = svg.append('defs');
  defs.append('marker').attr('id', 'arr').attr('viewBox', '0 -4 8 8')
    .attr('refX', 8).attr('refY', 0).attr('markerWidth', 5).attr('markerHeight', 5)
    .attr('orient', 'auto').append('path').attr('d', 'M0,-4L8,0L0,4').attr('fill', '#5a6480');

  const maxFiles = d3.max(clusters, d => d.files) || 1;
  const rScale = d3.scaleSqrt().domain([1, maxFiles]).range([18, 60]);
  const maxW = Math.max(...clusterEdges.map(e => e.weight), 1);

  const nodes = clusters.map(c => ({ ...c }));
  const nodeById = Object.fromEntries(nodes.map(n => [n.id, n]));
  const links = clusterEdges
    .filter(e => nodeById[e.source] && nodeById[e.target])
    .map(e => ({ ...e }));

  // Curved paths
  const linkG = g.append('g');
  const link = linkG.selectAll('path')
    .data(links).join('path')
    .attr('class', 'edge-path')
    .attr('stroke', d => clusterColor(d.source) + '99')
    .attr('stroke-width', d => 0.8 + (d.weight / maxW) * 5)
    .on('mouseover', (e, d) => {
      tip.innerHTML = '<div class="tip-title">' + d.source + ' → ' + d.target + '</div>' + row('Count', d.weight);
      tip.style.opacity = 1; moveTip(e);
    })
    .on('mousemove', moveTip).on('mouseout', hideTip);

  const nodeG = g.append('g');
  const node = nodeG.selectAll('g').data(nodes).join('g')
    .attr('class', 'node')
    .style('cursor', 'pointer')
    .call(d3.drag()
      .on('start', (e, d) => { if (!e.active) sim.alphaTarget(.3).restart(); d.fx = d.x; d.fy = d.y; })
      .on('drag',  (e, d) => { d.fx = e.x; d.fy = e.y; })
      .on('end',   (e, d) => { if (!e.active) sim.alphaTarget(0); d.fx = null; d.fy = null; }))
    .on('mouseover', (e, d) => showTip(e, d, 'cluster'))
    .on('mousemove', moveTip).on('mouseout', hideTip)
    .on('click', (e, d) => { sel = sel === d.id ? null : d.id; highlight(sel); renderSidebar(clusters); });

  node.append('circle')
    .attr('r', d => rScale(d.files))
    .attr('fill', d => clusterColor(d.id) + '28')
    .attr('stroke', d => clusterColor(d.id))
    .attr('stroke-width', 2);

  // Instability arc
  node.append('path')
    .attr('fill', 'none')
    .attr('stroke', d => modularColor(d.modularity))
    .attr('stroke-width', 3)
    .attr('d', d => {
      const r = rScale(d.files) + 4;
      const angle = d.modularity * 2 * Math.PI;
      const x = r * Math.sin(angle), y = -r * Math.cos(angle);
      const large = d.modularity > 0.5 ? 1 : 0;
      if (d.modularity >= 0.999) return 'M0,' + (-r) + ' A' + r + ',' + r + ' 0 1 1 0.01,' + (-r);
      return 'M0,' + (-r) + ' A' + r + ',' + r + ' 0 ' + large + ' 1 ' + x + ',' + y;
    });

  node.append('text').attr('class', 'node-label').attr('y', -4)
    .text(d => { const lbl = d.label ?? d.id; return lbl.length > 12 ? lbl.slice(0, 11) + '…' : lbl; });
  node.append('text').attr('class', 'node-sub').attr('y', 10)
    .text(d => d.files + 'f');

  function applyPositions() {
    link.attr('d', d => {
      const dx = d.target.x - d.source.x, dy = d.target.y - d.source.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const curve = dist * 0.25;
      const mx = (d.source.x + d.target.x) / 2 - curve * dy / dist;
      const my = (d.source.y + d.target.y) / 2 + curve * dx / dist;
      const tr = rScale(d.target.files || 1);
      const tx = d.target.x - (dx / dist) * tr;
      const ty = d.target.y - (dy / dist) * tr;
      return 'M' + d.source.x + ',' + d.source.y + ' Q' + mx + ',' + my + ' ' + tx + ',' + ty;
    });
    node.attr('transform', d => 'translate(' + d.x + ',' + d.y + ')');
  }

  sim = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(links).id(d => d.id)
      .distance(d => 60 + rScale(d.source.files || 1) + rScale(d.target.files || 1))
      .strength(.25))
    .force('charge', d3.forceManyBody().strength(d => -Math.pow(rScale(d.files), 2) * 3))
    .force('center', d3.forceCenter(0, 0))
    .force('collide', d3.forceCollide(d => rScale(d.files) + 20))
    .stop();

  // Pre-tick headless to convergence, then render settled positions in one frame
  const tickCount = Math.ceil(Math.log(sim.alphaMin()) / Math.log(1 - sim.alphaDecay()));
  for (let i = 0; i < tickCount; i++) sim.tick();
  applyPositions();
  fitView(svg, g, zoom, W, H, epoch);

  // Re-wire tick handler only for drag interaction
  sim.on('tick', applyPositions).restart();
}

// ══════════════════════════════════════════════════════════════════════════════
// MATRIX — coupling heatmap grid
// ══════════════════════════════════════════════════════════════════════════════
function drawMatrix(clusters, clusterEdges) {
  document.getElementById('svg').style.display = 'none';
  document.getElementById('canvas-wrap').style.overflow = 'auto';
  const wrap = document.getElementById('matrix-wrap');
  wrap.style.display = 'flex';
  wrap.innerHTML = '';

  const sorted = [...clusters].sort((a, b) => b.outEdges + b.inEdges - (a.outEdges + a.inEdges));
  const ids = sorted.map(c => c.id);
  const n = ids.length;

  // Build weight matrix
  const mat = Array.from({ length: n }, () => new Array(n).fill(0));
  const idIdx = Object.fromEntries(ids.map((id, i) => [id, i]));
  for (const e of clusterEdges) {
    const si = idIdx[e.source], ti = idIdx[e.target];
    if (si !== undefined && ti !== undefined) mat[si][ti] = e.weight;
  }
  const maxVal = Math.max(...mat.flat(), 1);

  const CELL = 28, LABEL = 120;
  const totalW = LABEL + n * CELL + 20;
  const totalH = LABEL + n * CELL + 20;

  const svgEl = d3.create('svg')
    .attr('width', totalW).attr('height', totalH);

  const defs = svgEl.append('defs');
  // Color scale: 0 → dark, maxVal → accent
  const colorScale = d3.scaleSequential()
    .domain([0, maxVal])
    .interpolator(d3.interpolate('#111420', '#7c6af7'));
  const hotScale = d3.scaleSequential()
    .domain([0, maxVal])
    .interpolator(d3.interpolate('#111420', '#f87171'));

  const g = svgEl.append('g').attr('transform', 'translate(' + LABEL + ',' + LABEL + ')');

  // Column labels (rotated)
  svgEl.append('g').attr('transform', 'translate(' + LABEL + ',0)')
    .selectAll('text').data(ids).join('text')
    .attr('x', (d, i) => i * CELL + CELL / 2)
    .attr('y', LABEL - 6)
    .attr('fill', (d, i) => clusterColor(d))
    .attr('font-size', 9).attr('text-anchor', 'start')
    .attr('transform', (d, i) => 'rotate(-55,' + (i * CELL + CELL / 2) + ',' + (LABEL - 6) + ')')
    .text(d => d.length > 14 ? d.slice(0, 13) + '…' : d);

  // Row labels
  svgEl.append('g').attr('transform', 'translate(0,' + LABEL + ')')
    .selectAll('text').data(ids).join('text')
    .attr('x', LABEL - 6)
    .attr('y', (d, i) => i * CELL + CELL / 2 + 3)
    .attr('fill', (d, i) => clusterColor(d))
    .attr('font-size', 9).attr('text-anchor', 'end')
    .text(d => d.length > 14 ? d.slice(0, 13) + '…' : d);

  // Cells
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const val = mat[r][c];
      // Detect mutual/bidirectional
      const bidirectional = val > 0 && mat[c][r] > 0;
      const fill = val === 0
        ? (r === c ? '#1e2240' : '#0d0f18')
        : (bidirectional ? hotScale(val) : colorScale(val));

      g.append('rect')
        .attr('class', 'grid-cell')
        .attr('x', c * CELL).attr('y', r * CELL)
        .attr('width', CELL - 2).attr('height', CELL - 2)
        .attr('fill', fill)
        .attr('stroke', r === c ? '#252840' : 'none')
        .attr('rx', 2)
        .on('mouseover', (e) => {
          if (val === 0 && r !== c) return;
          const backVal = mat[c][r];
          let html = '<div class="tip-title">' + ids[r] + ' → ' + ids[c] + '</div>' +
            row('Imports', val);
          if (backVal > 0 && r !== c) html += row('Back-imports ⚠', backVal) + row('Cycle risk', 'bidirectional');
          tip.innerHTML = html; tip.style.opacity = 1; moveTip(e);
        })
        .on('mousemove', moveTip).on('mouseout', hideTip);

      if (val > 0 && r !== c) {
        g.append('text')
          .attr('x', c * CELL + CELL / 2 - 1)
          .attr('y', r * CELL + CELL / 2 + 4)
          .attr('fill', val > maxVal * 0.6 ? '#fff' : '#a0aec0')
          .attr('font-size', 8).attr('text-anchor', 'middle')
          .text(val > 999 ? Math.round(val / 1000) + 'k' : val);
      }
    }
  }

  // Legend
  const legW = 120, legH = 8;
  const legG = svgEl.append('g').attr('transform', 'translate(' + LABEL + ',' + (LABEL + n * CELL + 10) + ')');
  const grad = defs.append('linearGradient').attr('id', 'mat-grad').attr('x1', '0%').attr('x2', '100%');
  grad.append('stop').attr('offset', '0%').attr('stop-color', '#111420');
  grad.append('stop').attr('offset', '100%').attr('stop-color', '#7c6af7');
  legG.append('rect').attr('width', legW).attr('height', legH).attr('rx', 2).attr('fill', 'url(#mat-grad)');
  legG.append('text').attr('y', legH + 10).attr('fill', '#5a6480').attr('font-size', 9).text('0');
  legG.append('text').attr('x', legW).attr('y', legH + 10).attr('fill', '#5a6480').attr('font-size', 9).attr('text-anchor', 'end').text(maxVal);
  legG.append('text').attr('x', legW + 12).attr('y', legH).attr('fill', '#f87171').attr('font-size', 9).text('■ bidirectional (cycle risk)');

  wrap.appendChild(svgEl.node());
}

// ══════════════════════════════════════════════════════════════════════════════
// CHORD — circular flow diagram
// ══════════════════════════════════════════════════════════════════════════════
function drawChord(svg, clusters, clusterEdges) {
  const W = document.getElementById('canvas-wrap').clientWidth;
  const H = document.getElementById('canvas-wrap').clientHeight;
  // 0.72 leaves room for rotated labels on all sides
  const size = Math.min(W, H) * 0.72;
  const R = size / 2;
  const IR = R - 36;
  const LABEL_R = R + 18;

  const zoom = d3.zoom().scaleExtent([0.2, 8]).on('zoom', e => g.attr('transform', e.transform));
  svg.call(zoom);

  // g centered in viewport; zoom transforms this group
  const g = svg.append('g').attr('transform', 'translate(' + (W / 2) + ',' + (H / 2) + ')');

  const sorted = [...clusters].sort((a, b) => b.files - a.files);
  const ids    = sorted.map(c => c.id);
  const labels = sorted.map(c => c.label ?? c.id);
  const n = ids.length;
  const idIdx = Object.fromEntries(ids.map((id, i) => [id, i]));

  // Matrix for chord
  const mat = Array.from({ length: n }, () => new Array(n).fill(0));
  for (const e of clusterEdges) {
    const si = idIdx[e.source], ti = idIdx[e.target];
    if (si !== undefined && ti !== undefined) mat[si][ti] = e.weight;
  }

  const chord = d3.chord().padAngle(.04).sortSubgroups(d3.descending)(mat);
  const arc    = d3.arc().innerRadius(IR).outerRadius(R);
  const ribbon = d3.ribbon().radius(IR - 2);

  // Arcs
  const arcG = g.append('g');
  arcG.selectAll('path')
    .data(chord.groups).join('path')
    .attr('class', 'chord-arc')
    .attr('fill', d => clusterColor(ids[d.index]) + 'cc')
    .attr('stroke', d => clusterColor(ids[d.index]))
    .attr('stroke-width', .5)
    .attr('d', arc)
    .on('mouseover', (e, d) => {
      const c = sorted[d.index];
      showTip(e, c, 'cluster');
      sel = c.id;
      highlight(sel);
      renderSidebar(clusters);
    })
    .on('mousemove', moveTip).on('mouseout', hideTip);

  // Labels
  arcG.selectAll('text')
    .data(chord.groups).join('text')
    .attr('transform', d => {
      const angle = (d.startAngle + d.endAngle) / 2;
      const x = LABEL_R * Math.sin(angle), y = -LABEL_R * Math.cos(angle);
      const rot = angle * 180 / Math.PI - 90;
      return 'translate(' + x + ',' + y + ') rotate(' + (angle > Math.PI ? rot + 180 : rot) + ')';
    })
    .attr('text-anchor', d => {
      const a = (d.startAngle + d.endAngle) / 2;
      return a > Math.PI ? 'end' : 'start';
    })
    .attr('fill', d => clusterColor(ids[d.index]))
    .attr('font-size', 10)
    .text(d => labels[d.index]);

  // Ribbons
  g.append('g').attr('fill-opacity', .65)
    .selectAll('path')
    .data(chord).join('path')
    .attr('class', 'chord-ribbon')
    .attr('d', ribbon)
    .attr('fill', d => clusterColor(ids[d.source.index]) + '88')
    .attr('stroke', d => clusterColor(ids[d.source.index]) + 'cc')
    .attr('stroke-width', .4)
    .on('mouseover', (e, d) => {
      tip.innerHTML = '<div class="tip-title">' + ids[d.source.index] + ' → ' + ids[d.target.index] + '</div>' +
        row('Count', d.source.value);
      tip.style.opacity = 1; moveTip(e);
    })
    .on('mousemove', moveTip).on('mouseout', hideTip);
}

// ── Init ────────────────────────────────────────────────────────────────────
requestAnimationFrame(draw);
window.addEventListener('resize', draw);
</script>
</body>
</html>`;

writeFileSync(join(OUT_DIR, "index.html"), html);
console.log(`Wrote index.html`);
console.log(`\nDone. Open: dep-graph-out/index.html`);
console.log(`\nTop 10 most-imported files:`);
graph.files
  .slice(0, 10)
  .forEach((f, i) =>
    console.log(`  ${i + 1}. ${f.path} (importedBy: ${f.importedBy})`),
  );
console.log(`\nTop 10 inter-cluster deps:`);
graph.clusterEdges
  .slice(0, 10)
  .forEach((e) => console.log(`  ${e.source} → ${e.target}  (${e.weight})`));
