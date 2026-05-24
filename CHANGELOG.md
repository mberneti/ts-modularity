# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/).

---

## [0.1.0] — 2026-05-24

### Added

- **Dependency graph builder** — scans `.ts` / `.tsx` files, resolves imports, groups files into clusters
- **Five interactive views** served as a self-contained HTML file:
  - Chord diagram (default)
  - Force-directed graph
  - DAG layout (sortable by modularity, file count, in-deps, name)
  - Coupling matrix with cycle-risk highlighting
  - **Move Suggestions** — per-file refactor candidates with confidence rating and copy-ready `git mv` commands
- **Modularity score** per cluster: `internal / (internal + external)` edges
- **`computeSuggestions(graph, threshold)`** programmatic API — returns `SuggestionsResult` with `gitMvCommands[]`
- **`dep-graph.config.json`** support — explicit module boundary rules, `excludeOther`, `modularityThreshold`
- **tsconfig path alias** resolution
- CLI flags: `--src`, `--out`, `--depth`, `--port`, `--no-serve`, `--help`
- Zero runtime dependencies

### Fixed

- Module rule matching now resolves paths relative to project root, not `--src` directory (rules like `src/api/*` now match correctly)
