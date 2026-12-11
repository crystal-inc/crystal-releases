#!/usr/bin/env bash
set -euo pipefail
umask 077

# No application files, npm credentials or pnpm hooks are copied here: only the
# integrity-only lockfile, plus the workspace settings and patch files pnpm 12
# checks the lockfile against (overrides, catalogs, patch hashes). All are data;
# --ignore-pnpmfile keeps the source's pnpm hooks from running.
fetch_directory="$RUNNER_TEMP/crystal-dependency-fetch"
mkdir -p "$fetch_directory"
cp "$RUNNER_TEMP/crystal-source/pnpm-lock.yaml" "$fetch_directory/pnpm-lock.yaml"
cp "$RUNNER_TEMP/crystal-source/pnpm-workspace.yaml" "$fetch_directory/pnpm-workspace.yaml"
cp -R "$RUNNER_TEMP/crystal-source/patches" "$fetch_directory/patches"
printf 'registry=https://registry.npmjs.org/\nignore-scripts=true\n' > "$fetch_directory/.npmrc"
cd "$fetch_directory"
pnpm fetch --ignore-scripts --ignore-pnpmfile --store-dir "$RUNNER_TEMP/crystal-pnpm-store"
