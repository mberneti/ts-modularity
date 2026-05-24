import { readFileSync, statSync } from "fs";
import { join } from "path";
import type { ModuleConfig, CompiledRule, ClusterKey } from "./types.js";

interface RawConfig {
  modules?: string[];
  excludeOther?: boolean;
  modularityThreshold?: number;
}

export function loadModuleConfig(root: string): ModuleConfig | null {
  const p = join(root, "dep-graph.config.json");
  try {
    statSync(p);
    const raw = JSON.parse(readFileSync(p, "utf8")) as RawConfig;
    const rules = raw.modules ?? [];
    if (rules.length === 0) return null;
    return { rules, excludeOther: raw.excludeOther ?? false };
  } catch {
    return null;
  }
}

export function compileRules(rules: string[]): CompiledRule[] {
  return rules.map((r) => {
    const norm = r.replace(/\\/g, "/").replace(/\/+$/, "");
    const isGlob = norm.endsWith("/*");
    const prefix = isGlob ? norm.slice(0, -2) : norm;
    return { prefix, glob: isGlob };
  });
}

export function clusterKeyFromRules(
  compiledRules: CompiledRule[],
  relFromSrc: string
): ClusterKey | null {
  for (const rule of compiledRules) {
    const prefix = rule.prefix;
    if (rule.glob) {
      const matched =
        prefix === ""
          ? true // "src/*" → match everything, cluster by first segment
          : relFromSrc.startsWith(prefix + "/");
      if (matched) {
        const rest = prefix === "" ? relFromSrc : relFromSrc.slice(prefix.length + 1);
        const parts = rest.split("/");
        const child = parts[0];
        if (!child) return null;
        const id = prefix === "" ? child : prefix + "/" + child;
        return { id, label: child };
      }
    } else {
      if (
        relFromSrc === prefix ||
        relFromSrc.startsWith(prefix + "/") ||
        relFromSrc.startsWith(prefix + ".")
      ) {
        return { id: prefix, label: prefix.split("/").pop() ?? prefix };
      }
    }
  }
  return null;
}
