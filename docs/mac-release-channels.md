# Crystal macOS channels

Use **Build macOS installers** for a Preview or a Nightly and **Manage Crystal releases** for promotion, renewal and rollback. Work from protected `main`. Public release assets, including historical `latest-*` tags and each release's `latest.json`, stay available. The old internal Latest pointer is archival. GitHub Latest continues to represent Stable.

## Install a private Preview

1. On the existing Apple team, register the macOS identifier `com.crystal.design.preview` and create its Developer ID provisioning profile with the existing certificate. Store its base64 contents as `PREVIEW_PROVISIONING_PROFILE_BASE64` in this repository. Leave the production profile unchanged. Deploy Preview-aware packaging in Crystal first.
2. Run **Build macOS installers** from this repository's protected `main` with **preview** and source **main**. Ignore the Nightly bump. The workflow pins the current Crystal source commit for both Macs. To test another trusted branch, first configure required reviewers for the `release-preview` GitHub environment. Use a protected source branch, review the pinned source and its helper, and paste the full source SHA into the approval comment.
3. After both Mac jobs succeed, open the draft from the workflow summary. Download the DMG for Apple Silicon (`aarch64`) or Intel (`x86_64`). Install **Crystal Preview.app** alongside Crystal. The draft identifies the commit and run. The installer uses a fixed local version of `0.1.0`. Keep the draft unpublished. A failed build can leave an empty or partial draft.
4. Sign in with a test account to keep cloud documents separate. The local profile, credentials and callback scheme are separate. Preview connects to the hosted API. Shared files opened from disk and cloud data on the same account are still real. Install a new DMG to try another build.

Preview skips public workflow artifacts, updater archives, channel reservations, notifications and channel updates. A draft is visible to repository writers. Preview cannot test automatic installation or approve a rollback pair.

## Before enabling publication

1. Deploy the dual-protocol server and the download page that can pause both installers. Preserve the existing Apple and Tauri signing configuration. Set the Actions variable `CRYSTAL_RELEASE_NOTIFY_URL` to the server's HTTPS `/app-updates/notify` endpoint. The OIDC audience is that URL without query parameters. The server must trust the two named workflows on this repository's main ref, including the scheduled renewal in `promote-release.yml`. The build workflow may refresh only Nightly.
2. Provision a separate Ed25519 key pair through the existing secret management process. Configure `CRYSTAL_RELEASE_DECISION_PRIVATE_KEY` as a PEM Actions secret and `CRYSTAL_RELEASE_DECISION_PUBLIC_KEY` as canonical standard base64 of the raw 32-byte public key, also configured on the server. Keep the private key in the publication steps only. Protect write access, require review of policy and tooling changes and allow the workflow to make conditional commits on main. Keep the same trust root for installed clients. Rotating it requires a coordinated client migration.
3. Check the migration baseline against the active release history immediately before rollout. The initial high-water mark reserves legacy Nightly 1.0.20 above Stable 1.0.18. Neither historical build is a v2 target. The first patch Nightly starts at 1.0.21. No v2 decision exists until publication. Keep the legacy Stable pointer unchanged through bootstrap.
4. Build a v2 Nightly A, test its signed archives and installers on Apple Silicon and Intel, then promote A through the existing increasing-version Stable path. Legacy clients skip older or equal versions and may need a higher corrective release if already affected. An older client cannot be taught to roll back by changing a pointer.

## Build and promote

The preparation job reserves the GitHub run ID, source commit, version, UTC run creation date, public key and counters in `channels/state.json` before the architecture matrix. Preview builds do not reserve identities. Reruns use the original allocation and source. Failed reservations that reached main consume their numbers. Never edit the generated ledger, build records or channel pointers manually.

| Event | Numeric version | Nightly display | Global build number |
| --- | --- | --- | --- |
| First Nightly | 1.0.21 | 1.0.21-nightly.20270102.1 | 1 |
| Second Nightly, another day | 1.0.21 | 1.0.21-nightly.20270103.2 | 2 |
| Promote the second Nightly | 1.0.21 | Same package | 2 |
| Next patch Nightly | 1.0.22 | 1.0.22-nightly.20270103.1 | 3 |

The bump applies only when opening a new base. The global sequence and highest promoted version survive rollback. The visible suffix counts allocations within the exact base and survives date changes. Both architectures receive `CRYSTAL_RELEASE_VERSION`, `CRYSTAL_RELEASE_BUILD_ID`, `CRYSTAL_RELEASE_BUILD_NUMBER`, `CRYSTAL_RELEASE_NIGHTLY_NUMBER`, `CRYSTAL_RELEASE_BUILD_DATE` and the public key. CI checks the private package metadata against those values before uploading the allowlist. Only a source with explicit updater identity support is eligible.

Choose **Promote Nightly to Stable**. Leave the ID blank for Nightly at dispatch, or select a verified historical Nightly that still exceeds the Stable high-water mark. Promotion checks the archived build record against the committed copy and verifies the bytes of both installers, updater archives and signatures. It copies those exact assets to Stable. An obsolete in-flight Nightly whose version has already reached Stable must be replaced with a fresh run.

## Approve a return path

Approval is a reviewed change to `channels/policy.json`. The initial list is empty. For the precise source B and destination A, retain a verification report in controlled storage. Record its SHA-256 digest in the review and the policy. Require the report to identify both immutable run IDs, package hashes, tested server revision and both CPU architectures. Exercise a clean B install, A → B → A, rollback while staging, ordinary exit, interrupted replacement, SQLite, documents, history, offline writes, the unsent queue and exactly-once sync against the current server. Reject a return that would restore an old profile or lose any work. Reassess approvals when storage or server compatibility changes.

Each entry names a single direction and purpose. For example, after replacing these illustrative values with the tested IDs and report digest, an entry has this shape.

```json
{
  "from": "102",
  "to": "101",
  "purpose": "rollback",
  "evidenceSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

Add a separate `switch` entry for an approved voluntary downgrade. After merging policy changes, run **Renew decisions** to apply them immediately. This advances revisions and signs decisions without touching application bundles. An approved rollback must also target a previously offered build in the affected channel, above or at the security floor and free of revocation. Each channel records its newest eligible fallback and evidence digest. Withdraw approvals that no longer hold. Raise `minimumVersion` through review and renew both channels immediately. The floor cannot decrease.

## Withdraw and recover

Choose **Rollback Stable** or **Rollback Nightly** once. No build ID is required. The dispatch commit binds the operation to the selected source and revision. If both channels offer B, each selects its own tested fallback. A healthy channel keeps its offer. GitHub's shared concurrency group serializes publication, renewal, rollback and identity reservation. A conditional main ref update atomically records affected pointers, signed decisions and revocations. If a race invalidates the dispatch, inspect the new state before initiating another rollback.

With no verified fallback, the signed target is null and the legacy file contains a stopped marker with no package URL. Stable uses an installer-free GitHub Latest notice, the API withholds the legacy offer and the website must show unavailability. Prepare a corrective C with a new run. Historical direct links and prior downloads still exist.

Read the workflow summary for actor, source, target, revision, OIDC acknowledgements, API and raw fallback probes, GitHub Latest, website links and downloaded installer checksums. Allow for edge caches. On partial failure, **re-run the failed job in the same run**. If the commit already succeeded it reconciles the recorded offer, keeping the block in force. A superseded operation cannot withdraw the next build. Use **Renew decisions** to reconcile the current state after a superseding publication. A successful distribution check says nothing about disconnected Macs.

## Expiry and monitoring

Each decision is valid for seven days. The daily 04:17 UTC scheduled workflow rechecks active release assets, increments per-channel revisions and signs fresh decisions even when the version stays fixed. Monitor scheduled runs and expiry independently. Investigate missed daily runs and run **Renew decisions** before the remaining validity falls below 48 hours. Ensure scheduled workflows stay enabled during quiet periods. Expired v2 decisions cannot install updates. A paused channel remains paused until a verified replacement is published.

Local checks use Node from `.node-version`, `npm ci --ignore-scripts`, `npm run check-types` and `npm test`. The automated tests use ephemeral signing keys and simulated distribution. Acceptance still requires the installed-app rehearsal and real distribution checks in an isolated environment.
