#!/usr/bin/env bash
# Publish the workspace release train to npm: stage -> approve (2FA) -> verify
# -> deprecate the previous versions. Covers the manual steps in
# docs/releasing.md after the GitHub Release has been created (or replaces
# them when the CI staging job failed, e.g. npm OIDC/trusted-publisher auth).
#
# Usage:
#   scripts/publish-release.sh                 # stage, approve, verify, deprecate
#   scripts/publish-release.sh stage           # stage unpublished versions only
#   scripts/publish-release.sh approve         # approve staged versions + verify
#   scripts/publish-release.sh verify          # wait until every version is on npm
#   scripts/publish-release.sh deprecate       # deprecate the previous versions
#   scripts/publish-release.sh --dry-run ...   # print what would run (no npm writes)
#
# Flags:
#   --dry-run        print the npm commands instead of running the write steps
#   --message TEXT   deprecation message (default: "superseded by <version>")
#
# Prereqs:
#   - npm login on this machine (2FA); `npm stage` needs npm >= 11.15
#     (npm i -g npm@12.2.3, the version the release workflow pins)
#   - versions already bumped in every package.json (see docs/releasing.md)
#
# Staging order follows the dependency chain: shared -> routing-core ->
# compaction -> router -> pi-router. Already-published or already-staged
# versions are skipped, so re-running after a partial failure is safe.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$PWD

# Package directories in dependency order.
PACKAGE_DIRS=(
  packages/shared
  packages/routing-core
  packages/compaction
  packages/router
  packages/pi-router
)

DRY_RUN=0
MESSAGE=""
COMMAND=""
while [ $# -gt 0 ]; do
  case "$1" in
    stage|approve|verify|deprecate|all) COMMAND=$1 ;;
    --dry-run) DRY_RUN=1 ;;
    --message) shift; MESSAGE=${1:-} ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done
COMMAND=${COMMAND:-all}

pkg_field() { # <dir> <field>
  node -p "require('./$1/package.json').$2"
}
pkg_name() { pkg_field "$1" name; }
pkg_version() { pkg_field "$1" version; }

dry() { [ "$DRY_RUN" = 1 ]; }
run() {
  if dry; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

require_auth() {
  if dry; then return 0; fi
  npm whoami >/dev/null 2>&1 || {
    echo "Not logged in to npm — run: npm login" >&2
    exit 1
  }
}

is_published() { npm view "$1@$2" version >/dev/null 2>&1; }

# Print the stage id of name@version from `npm stage list --json` (empty if none).
stage_id_for() {
  local name="$1" version="$2"
  (npm stage list --json 2>/dev/null || true) | node -e '
    const fs = require("fs")
    const [name, version] = process.argv.slice(1)
    let data
    try { data = JSON.parse(fs.readFileSync(0, "utf8")) } catch { process.exit(0) }
    const items = Array.isArray(data) ? data : (data.stages ?? data.items ?? Object.values(data))
    const find = (o) => {
      if (Array.isArray(o)) { for (const v of o) { const r = find(v); if (r) return r } return null }
      if (o && typeof o === "object") {
        if ((o.name === name || o.packageName === name) && String(o.version) === version) {
          for (const k of ["id", "stageId", "stage_id", "uuid"]) if (o[k]) return o[k]
          return Object.values(o).find((v) => typeof v === "string" && /^[0-9a-f-]{36}$/.test(v)) ?? null
        }
        for (const v of Object.values(o)) { const r = find(v); if (r) return r }
      }
      return null
    }
    const id = find(items)
    if (id) process.stdout.write(String(id))
  ' "$name" "$version"
}

# Highest published version lower than the given one (semver-by-number).
previous_version() {
  local name="$1" version="$2"
  (npm view "$name" versions --json 2>/dev/null || true) | node -e '
    const [version] = process.argv.slice(1)
    const parse = (v) => v.split(/[.-]/).slice(0, 3).map((n) => Number(n) || 0)
    const lt = (a, b) => {
      const [x, y] = [parse(a), parse(b)]
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]
      return false
    }
    let data
    try { data = JSON.parse(require("fs").readFileSync(0, "utf8")) } catch { process.exit(0) }
    const versions = (Array.isArray(data) ? data : [data])
      .filter((v) => typeof v === "string" && !v.includes("-") && lt(v, version))
      .sort((a, b) => { const [x, y] = [parse(a), parse(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] })
    if (versions.length) process.stdout.write(versions[versions.length - 1])
  ' "$version"
}

stage_all() {
  require_auth
  for dir in "${PACKAGE_DIRS[@]}"; do
    local name version id
    name=$(pkg_name "$dir")
    version=$(pkg_version "$dir")
    if is_published "$name" "$version"; then
      echo "== $name@$version already published — skipping"
      continue
    fi
    id=$(stage_id_for "$name" "$version")
    if [ -n "$id" ]; then
      echo "== $name@$version already staged ($id) — skipping"
      continue
    fi
    echo "== staging $name@$version ($dir)"
    if dry; then
      echo "[dry-run] (cd $dir && npm stage publish --access public)"
      continue
    fi
    local out
    if ! out=$( (cd "$dir" && npm stage publish --access public) 2>&1 ); then
      # E409 "Cannot stage previously published version" means the version is
      # already in npm's stage area (or was approved by a concurrent run).
      if echo "$out" | grep -q "Cannot stage previously published version" &&
         { is_published "$name" "$version" || [ -n "$(stage_id_for "$name" "$version")" ]; }; then
        echo "== $name@$version already staged/published — skipping"
        continue
      fi
      echo "$out" >&2
      exit 1
    fi
    echo "$out" | grep -E "staged with id|Staging to" || true
    if ! echo "$out" | grep -q "staged with id"; then
      echo "staging $name@$version did not report a stage id:" >&2
      echo "$out" >&2
      exit 1
    fi
  done
}

approve_all() {
  require_auth
  local ids=()
  for dir in "${PACKAGE_DIRS[@]}"; do
    local name version id
    name=$(pkg_name "$dir")
    version=$(pkg_version "$dir")
    if id=$(stage_id_for "$name" "$version") && [ -n "$id" ]; then
      echo "staged: $name@$version -> $id"
      ids+=("$id")
    elif is_published "$name" "$version"; then
      echo "published: $name@$version"
    elif dry; then
      echo "[dry-run] not staged yet: $name@$version"
    else
      echo "!! $name@$version is neither staged nor published — run: $0 stage" >&2
      exit 1
    fi
  done
  if [ "${#ids[@]}" -eq 0 ]; then
    echo "nothing staged to approve"
    return 0
  fi
  if dry; then
    echo "[dry-run] scripts/approve-staged.sh ${ids[*]}"
    return 0
  fi
  echo "== approving ${#ids[@]} staged version(s) in dependency order (2FA prompt per package)"
  bash "$ROOT/scripts/approve-staged.sh" "${ids[@]}"
}

verify_all() {
  for dir in "${PACKAGE_DIRS[@]}"; do
    local name version got=""
    name=$(pkg_name "$dir")
    version=$(pkg_version "$dir")
    if dry; then
      echo "[dry-run] npm view $name@$version version"
      continue
    fi
    for _ in $(seq 1 12); do
      got=$(npm view "$name@$version" version 2>/dev/null || true)
      [ "$got" = "$version" ] && break
      sleep 5
    done
    if [ "$got" != "$version" ]; then
      echo "!! $name@$version is not visible on npm yet (got: ${got:-none})" >&2
      exit 1
    fi
    echo "ok $name@$version"
  done
}

deprecate_all() {
  require_auth
  # Refuse to deprecate anything unless every new version is actually live.
  for dir in "${PACKAGE_DIRS[@]}"; do
    local name version
    name=$(pkg_name "$dir")
    version=$(pkg_version "$dir")
    if dry; then
      echo "[dry-run] npm view $name@$version version"
      continue
    fi
    if ! is_published "$name" "$version"; then
      echo "!! $name@$version is not published yet — refusing to deprecate the previous version" >&2
      exit 1
    fi
  done
  for dir in "${PACKAGE_DIRS[@]}"; do
    local name version prev message
    name=$(pkg_name "$dir")
    version=$(pkg_version "$dir")
    prev=$(previous_version "$name" "$version")
    if [ -z "$prev" ]; then
      echo "== $name has no earlier published version — skipping deprecate"
      continue
    fi
    message=${MESSAGE:-superseded by $version}
    echo "== deprecating $name@$prev ($message)"
    run npm deprecate "$name@$prev" "$message"
  done
}

case "$COMMAND" in
  stage) stage_all ;;
  approve) approve_all; verify_all ;;
  verify) verify_all ;;
  deprecate) deprecate_all ;;
  all) stage_all; approve_all; verify_all; deprecate_all ;;
esac
echo "publish-release: $COMMAND ok"
