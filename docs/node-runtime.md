# Node runtime

Crystal does not ship Node. On first launch the app installs the runtime pinned
by its catalog from release `node-runtime-<version>` here: the official Node.js
build for each architecture, re-signed with Crystal's Developer ID and only the
JIT entitlements, plus npm.

To update Node:

1. Run **Build Node runtime** (`node-runtime.yml`) with the Node.js version.
   It builds both architectures on their own runners with the build script
   from the selected Crystal commit, signs them with the existing Developer ID
   secrets and publishes the archives with `catalog.json`. A published version
   is never replaced; turn **publish** off to build without releasing.
2. In Crystal, run `pnpm --filter native node-runtime sync --version <version>`
   and merge the catalog change. It verifies the published runtime first.

Publish before merging: an app whose catalog names an unpublished runtime
cannot start its AI helpers.
