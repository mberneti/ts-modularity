import { readFileSync } from "fs";
import { relative, join, basename } from "path";
import { compileRules, clusterKeyFromRules } from "./config.js";
import { collectFiles, extractImports, resolveImport } from "./files.js";
import type {
  Graph,
  FileNode,
  ClusterNode,
  Edge,
  ClusterEdge,
  ModuleConfig,
  ClusterKey,
} from "./types.js";

function clusterKey(
  absPath: string,
  root: string,
  srcDir: string,
  depth: number,
  moduleConfig: ModuleConfig | null
): ClusterKey | null {
  const relFromSrc = relative(srcDir, absPath);
  if (moduleConfig) {
    const compiled = compileRules(moduleConfig.rules);
    const relFromRoot = relative(root, absPath);
    const fromRules = clusterKeyFromRules(compiled, relFromRoot);
    if (fromRules) return fromRules;
    if (moduleConfig.excludeOther) return null;
    return { id: "<other>", label: "<other>" };
  }
  const id = relFromSrc.split("/").slice(0, depth).join("/") || "<root>";
  return { id, label: id.split("/").pop() ?? id };
}

export function buildGraph(
  root: string,
  srcDir: string,
  outDirRelative: string,
  depth: number,
  moduleConfig: ModuleConfig | null,
  aliases: Record<string, string>
): Graph {
  console.log(`Scanning ${srcDir} ...`);
  const files = collectFiles(srcDir);
  console.log(`Found ${files.length} TS/TSX files`);

  const fileSet = new Set(files);
  const nodeMap = new Map<string, FileNode>();
  const edges: Edge[] = [];

  for (const f of files) {
    const rel = relative(srcDir, f);
    const ck = clusterKey(f, root, srcDir, depth, moduleConfig);
    if (!ck) continue;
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

  const edgeSet = new Set<string>();
  for (const f of files) {
    if (!nodeMap.has(f)) continue;
    let code: string;
    try { code = readFileSync(f, "utf8"); } catch { continue; }
    for (const imp of extractImports(code)) {
      const resolved = resolveImport(imp, f, aliases);
      if (!resolved || !fileSet.has(resolved) || resolved === f) continue;
      if (!nodeMap.has(resolved)) continue;
      const key = `${relative(srcDir, f)}→${relative(srcDir, resolved)}`;
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      edges.push({ source: relative(srcDir, f), target: relative(srcDir, resolved) });
      nodeMap.get(f)!.imports++;
      nodeMap.get(resolved)!.importedBy++;
    }
  }

  // Cluster graph
  const clusterNodes = new Map<string, ClusterNode>();
  for (const node of nodeMap.values()) {
    if (!clusterNodes.has(node.cluster)) {
      clusterNodes.set(node.cluster, {
        id: node.cluster,
        label: node.clusterLabel,
        files: 0,
        outEdges: 0,
        inEdges: 0,
        internalEdges: 0,
        modularity: 0,
        coupling: 0,
        cohesion: 0,
      });
    }
    clusterNodes.get(node.cluster)!.files++;
  }

  const clusterEdgeMap = new Map<string, number>();
  for (const e of edges) {
    const sc = nodeMap.get(join(srcDir, e.source))?.cluster;
    const tc = nodeMap.get(join(srcDir, e.target))?.cluster;
    if (!sc || !tc) continue;
    if (sc === tc) {
      clusterNodes.get(sc)!.internalEdges++;
      continue;
    }
    const key = `${sc}→${tc}`;
    clusterEdgeMap.set(key, (clusterEdgeMap.get(key) ?? 0) + 1);
  }

  for (const [key, count] of clusterEdgeMap) {
    const [src, tgt] = key.split("→");
    clusterNodes.get(src)!.outEdges += count;
    clusterNodes.get(tgt)!.inEdges += count;
  }

  for (const cn of clusterNodes.values()) {
    const coupling = cn.outEdges + cn.inEdges;
    const cohesion = cn.internalEdges;
    cn.modularity =
      coupling + cohesion === 0
        ? 1
        : +(cohesion / (coupling + cohesion)).toFixed(3);
    cn.coupling = coupling;
    cn.cohesion = cohesion;
  }

  const clusterEdges: ClusterEdge[] = [...clusterEdgeMap.entries()]
    .map(([key, weight]) => {
      const [source, target] = key.split("→");
      return { source, target, weight };
    })
    .sort((a, b) => b.weight - a.weight);

  return {
    meta: {
      generated: new Date().toISOString(),
      srcDir: relative(root, srcDir),
      totalFiles: files.length,
      totalEdges: edges.length,
      totalClusters: clusterNodes.size,
      clusterDepth: depth,
    },
    clusters: [...clusterNodes.values()].sort((a, b) => b.files - a.files),
    clusterEdges,
    files: [...nodeMap.values()].sort((a, b) => b.importedBy - a.importedBy),
    edges,
  };
}
