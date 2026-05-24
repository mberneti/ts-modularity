export interface FileNode {
  id: string;
  label: string;
  path: string;
  cluster: string;
  clusterLabel: string;
  imports: number;
  importedBy: number;
}

export interface ClusterNode {
  id: string;
  label: string;
  files: number;
  outEdges: number;
  inEdges: number;
  internalEdges: number;
  modularity: number;
  coupling: number;
  cohesion: number;
}

export interface Edge {
  source: string;
  target: string;
}

export interface ClusterEdge {
  source: string;
  target: string;
  weight: number;
}

export interface GraphMeta {
  generated: string;
  srcDir: string;
  totalFiles: number;
  totalEdges: number;
  totalClusters: number;
  clusterDepth: number;
}

export interface Graph {
  meta: GraphMeta;
  clusters: ClusterNode[];
  clusterEdges: ClusterEdge[];
  files: FileNode[];
  edges: Edge[];
}

export interface CompiledRule {
  prefix: string;
  glob: boolean;
}

export interface ModuleConfig {
  rules: string[];
  excludeOther: boolean;
}

export interface ClusterKey {
  id: string;
  label: string;
}

export interface CliOptions {
  src: string;
  out: string;
  depth: number;
  port: number;
  noServe: boolean;
}

export interface MoveSuggestion {
  file: string;
  fromCluster: string;
  fromLabel: string;
  toCluster: string;
  toLabel: string;
  score: number;
  affinity: number;
  confidence: "high" | "medium" | "low";
}

export interface ClusterSuggestions {
  cluster: ClusterNode;
  suggestions: MoveSuggestion[];
}

export interface SuggestionsResult {
  threshold: number;
  badClusters: ClusterSuggestions[];
  gitMvCommands: string[];
}
