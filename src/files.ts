import { readFileSync, readdirSync, statSync } from "fs";
import { join, dirname } from "path";

export function collectFiles(dir: string): string[] {
  const results: string[] = [];
  const walk = (d: string): void => {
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

const IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

export function extractImports(code: string): string[] {
  const imports = new Set<string>();
  for (const re of [IMPORT_RE, DYNAMIC_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) imports.add(m[1]);
  }
  return [...imports];
}

const EXTS = [".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"];

export function resolveImport(
  importPath: string,
  fromFile: string,
  aliases: Record<string, string>
): string | null {
  if (importPath.startsWith(".")) {
    const base = join(dirname(fromFile), importPath);
    if (/\.(ts|tsx)$/.test(importPath)) {
      try { statSync(base); return base; } catch { return null; }
    }
    if (/\.(js|jsx)$/.test(importPath)) {
      // TS projects import "./foo.js" but source file is foo.ts — remap extension
      for (const tsExt of [".ts", ".tsx"]) {
        const remapped = base.replace(/\.(js|jsx)$/, tsExt);
        try { statSync(remapped); return remapped; } catch { /* try next */ }
      }
      try { statSync(base); return base; } catch { return null; }
    }
    for (const ext of EXTS) {
      try { statSync(base + ext); return base + ext; } catch { /* try next */ }
    }
    return null;
  }
  for (const [alias, aliasRoot] of Object.entries(aliases)) {
    if (importPath === alias || importPath.startsWith(alias + "/")) {
      const rest = importPath.slice(alias.length).replace(/^\//, "");
      const base = join(aliasRoot, rest);
      if (/\.(ts|tsx)$/.test(rest)) {
        try { statSync(base); return base; } catch { return null; }
      }
      if (/\.(js|jsx)$/.test(rest)) {
        for (const tsExt of [".ts", ".tsx"]) {
          const remapped = base.replace(/\.(js|jsx)$/, tsExt);
          try { statSync(remapped); return remapped; } catch { /* try next */ }
        }
        try { statSync(base); return base; } catch { return null; }
      }
      for (const ext of EXTS) {
        try { statSync(base + ext); return base + ext; } catch { /* try next */ }
      }
      return null;
    }
  }
  return null;
}

export function loadAliases(root: string): Record<string, string> {
  const tsconfigPath = join(root, "tsconfig.json");
  try {
    const raw = readFileSync(tsconfigPath, "utf8")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/,\s*([}\]])/g, "$1");
    const tsconfig = JSON.parse(raw) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    const paths = tsconfig.compilerOptions?.paths ?? {};
    const aliases: Record<string, string> = {};
    for (const [alias, targets] of Object.entries(paths)) {
      const clean = alias.replace("/*", "");
      const target = (targets[0] ?? "").replace("/*", "").replace("./", "");
      aliases[clean] = join(root, target);
    }
    return aliases;
  } catch {
    return {};
  }
}
