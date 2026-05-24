#!/usr/bin/env node
import { resolve, relative } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { buildGraph } from "./graph.js";
import { buildHtml } from "./html.js";
import { loadModuleConfig } from "./config.js";
import { loadAliases } from "./files.js";
import { serve } from "./server.js";
import type { CliOptions } from "./types.js";

function parseArgs(argv: string[]): CliOptions {
  const args = argv.slice(2);
  const get = (flag: string, def: string): string => {
    const i = args.indexOf(flag);
    return i !== -1 ? (args[i + 1] ?? def) : def;
  };
  const has = (flag: string): boolean => args.includes(flag);
  return {
    src: get("--src", "."),
    out: get("--out", "./dep-graph-out"),
    depth: parseInt(get("--depth", "1"), 10),
    port: parseInt(get("--port", "3008"), 10),
    noServe: has("--no-serve"),
  };
}

function printHelp(): void {
  console.log(`
ts-modularity — TypeScript dependency graph generator

Usage:
  npx ts-modularity [options]

Options:
  --src <dir>    Source directory to scan        (default: .)
  --out <dir>    Output directory for artifacts  (default: ./dep-graph-out)
  --depth <n>    Cluster depth fallback          (default: 1)
  --port <n>     Preferred HTTP port             (default: 3008)
  --no-serve     Write files only, skip server
  --help         Show this help

Config:
  dep-graph.config.json  — optional, place in project root
`);
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  const opts = parseArgs(process.argv);
  const ROOT = process.cwd();
  const SRC_DIR = resolve(ROOT, opts.src);
  const OUT_DIR = resolve(ROOT, opts.out);

  const moduleConfig = loadModuleConfig(ROOT);
  if (moduleConfig) {
    console.log(
      `Module config: ${moduleConfig.rules.length} rules loaded${moduleConfig.excludeOther ? ", excludeOther=true" : ""}`
    );
  }

  const aliases = loadAliases(ROOT);
  const graph = buildGraph(ROOT, SRC_DIR, opts.out, opts.depth, moduleConfig, aliases);

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "graph.json"), JSON.stringify(graph, null, 2));
  console.log(
    `Wrote graph.json  (${graph.clusters.length} clusters, ${graph.files.length} files, ${graph.edges.length} edges)`
  );

  const srcLabel = relative(ROOT, SRC_DIR);
  const html = buildHtml(graph, srcLabel);
  writeFileSync(join(OUT_DIR, "index.html"), html);
  console.log(`Wrote index.html`);

  console.log(`\nTop 10 most-imported files:`);
  graph.files.slice(0, 10).forEach((f, i) =>
    console.log(`  ${i + 1}. ${f.path} (importedBy: ${f.importedBy})`)
  );
  console.log(`\nTop 10 inter-cluster deps:`);
  graph.clusterEdges
    .slice(0, 10)
    .forEach((e) => console.log(`  ${e.source} → ${e.target}  (${e.weight})`));

  if (!opts.noServe) {
    await serve(graph, srcLabel, opts.port);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
