# Node runtime

Crystal does not ship Node. On first launch the app installs the runtime pinned
by its catalog from release `node-runtime-<version>` here: the official Node.js
build for each architecture, re-signed with Crystal's Developer ID and only the
JIT entitlements, plus npm.

The version has one source: Crystal's
`apps/native/src-tauri/src/local_ai/node_runtime/version`. To update Node:

1. In Crystal, change that line on a branch and push it.
2. Run **Build Node runtime** (`node-runtime.yml`) with that branch as
   `source_ref`. It reads the version from the branch, builds both
   architectures on their own runners with the branch's build script, signs
   them with the existing Developer ID secrets and publishes the archives with
   `catalog.json`. A published version is never replaced; turn **publish** off
   to build without releasing.
3. On the branch, run `pnpm --filter native node-runtime sync`. It verifies
   the published runtime for both architectures and writes the catalog. Merge.

Until step 3, Crystal's tests fail on purpose: the catalog does not match the
version yet, so an unpublished runtime cannot be merged.
