import type {
  Graph,
  ClusterNode,
  MoveSuggestion,
  ClusterSuggestions,
  SuggestionsResult,
} from "./types.js";

export function computeSuggestions(
  graph: Graph,
  threshold = 0.4,
  topN = 10
): SuggestionsResult {
  const clusterById = Object.fromEntries(graph.clusters.map((c) => [c.id, c]));
  const fileByPath = Object.fromEntries(graph.files.map((f) => [f.path, f]));

  // external edges per file: path → { targetCluster → count }
  const fileExternalOut: Record<string, Record<string, number>> = {};
  const fileExternalIn: Record<string, Record<string, number>> = {};

  for (const e of graph.edges) {
    const sf = fileByPath[e.source];
    const tf = fileByPath[e.target];
    if (!sf || !tf) continue;
    if (sf.cluster === tf.cluster) continue;

    if (!fileExternalOut[e.source]) fileExternalOut[e.source] = {};
    fileExternalOut[e.source][tf.cluster] =
      (fileExternalOut[e.source][tf.cluster] ?? 0) + 1;

    if (!fileExternalIn[e.target]) fileExternalIn[e.target] = {};
    fileExternalIn[e.target][sf.cluster] =
      (fileExternalIn[e.target][sf.cluster] ?? 0) + 1;
  }

  function dominantExternalCluster(
    filePath: string,
    ownCluster: string
  ): { cluster: string; score: number } | null {
    const out = fileExternalOut[filePath] ?? {};
    const inn = fileExternalIn[filePath] ?? {};
    const scores: Record<string, number> = {};
    for (const [c, n] of Object.entries(out)) {
      if (c !== ownCluster) scores[c] = (scores[c] ?? 0) + n * 2;
    }
    for (const [c, n] of Object.entries(inn)) {
      if (c !== ownCluster) scores[c] = (scores[c] ?? 0) + n;
    }
    const best = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
    return best ? { cluster: best[0], score: best[1] } : null;
  }

  const badClusters = graph.clusters
    .filter((c) => c.modularity > threshold)
    .sort((a, b) => b.modularity - a.modularity);

  const allSuggestions: MoveSuggestion[] = [];

  const clusterSuggestions: ClusterSuggestions[] = badClusters.map(
    (cluster) => {
      const clusterFiles = graph.files.filter((f) => f.cluster === cluster.id);
      const suggestions: MoveSuggestion[] = [];

      for (const f of clusterFiles) {
        const dom = dominantExternalCluster(f.path, cluster.id);
        if (!dom) continue;

        const totalExternal =
          Object.values(fileExternalOut[f.path] ?? {}).reduce(
            (s, n) => s + n,
            0
          ) +
          Object.values(fileExternalIn[f.path] ?? {}).reduce(
            (s, n) => s + n,
            0
          );
        const affinity =
          totalExternal === 0
            ? 0
            : +(
                dom.score /
                (dom.score + totalExternal - dom.score + 1)
              ).toFixed(2);

        if (dom.score >= 2) {
          const confidence: MoveSuggestion["confidence"] =
            affinity >= 0.7 ? "high" : affinity >= 0.4 ? "medium" : "low";
          suggestions.push({
            file: f.path,
            fromCluster: cluster.id,
            fromLabel: cluster.label,
            toCluster: dom.cluster,
            toLabel: clusterById[dom.cluster]?.label ?? dom.cluster,
            score: dom.score,
            affinity,
            confidence,
          });
        }
      }

      suggestions.sort((a, b) => b.score - a.score);
      const shown = suggestions.slice(0, topN);
      allSuggestions.push(...shown);
      return { cluster, suggestions: shown };
    }
  );

  const gitMvCommands = allSuggestions.map((s) => {
    const fileName = s.file.split("/").pop()!;
    const toPath = `src/${s.toCluster}/${fileName}`;
    return `git mv src/${s.file} ${toPath}`;
  });

  return { threshold, badClusters: clusterSuggestions, gitMvCommands };
}
