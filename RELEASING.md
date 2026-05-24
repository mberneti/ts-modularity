# Releasing

## Prerequisites

- npm account with publish access to `ts-modularity`
- Node.js 18+
- Clean working tree on `main`

---

## Steps

### 1. Finish the code

```sh
npm run build          # must pass clean
```

### 2. Update CHANGELOG.md

Add a new `## [x.y.z] — YYYY-MM-DD` section at the top. Move unreleased items from `## [Unreleased]` if you use that pattern.

### 3. Bump the version

```sh
# patch: bug fixes only
npm version patch

# minor: new backwards-compatible features
npm version minor

# major: breaking changes
npm version major
```

`npm version` updates `package.json`, commits the change, and creates a git tag (`v0.2.0`, etc.).

### 4. Push the tag

```sh
git push origin main --follow-tags
```

### 5. Publish to npm

```sh
npm login          # first time or after session expiry
npm publish
```

Verify it landed:

```sh
npm info ts-modularity
npx ts-modularity --help    # smoke-test the published bin
```

### 6. Create a GitHub release (optional)

```sh
gh release create v$(node -p "require('./package.json').version") \
  --title "v$(node -p "require('./package.json').version")" \
  --notes-file CHANGELOG.md
```

---

## Version policy

| Change type | Bump |
|-------------|------|
| Bug fix, doc update | `patch` |
| New view, new API export, new config field | `minor` |
| Removed export, changed function signature, changed CLI flag | `major` |

---

## Hotfix flow

```sh
git checkout main
# fix the bug, update CHANGELOG.md
npm version patch
git push origin main --follow-tags
npm publish
```

No separate release branches — this project is small enough to release straight from `main`.
