import assert from "node:assert/strict";
import test from "node:test";
import {
  requirePromotion,
  verifyAsset,
  createUpdateManifest,
  verifyArtifacts,
} from "../channels.ts";

import { build, bytes, nightly, artifacts } from "./fixtures.ts";

test("only verified v2 Nightlies can be promoted to Stable", () => {
  const result = requirePromotion({
    sourceRecord: nightly,
    build,
    actor: "maintainer",
  });
  assert.equal(result.channel.channel, "stable");
  assert.equal(result.channel.sourceChannel, "nightly");
  assert.deepEqual(result.build, build);
  for (const source of [
    { ...nightly, channel: "latest", sourceChannel: "nightly" },
    { ...nightly, channel: "stable", sourceChannel: "latest" },
    { ...nightly, buildId: "124" },
  ])
    assert.throws(() =>
      requirePromotion({ sourceRecord: source, build, actor: "maintainer" }),
    );
  const legacy = {
    ...build,
    buildNumber: undefined,
    nightlyNumber: undefined,
    buildDate: undefined,
    decisionPublicKey: undefined,
  };
  assert.throws(() =>
    requirePromotion({
      sourceRecord: nightly,
      build: legacy,
      actor: "maintainer",
    }),
  );
  verifyAsset(bytes, result.build.installers.aarch64);
  assert.throws(() =>
    verifyAsset(Buffer.from("modified app"), result.build.installers.aarch64),
  );
});

test("invalid build records and unrelated source channels cannot be promoted", () => {
  for (const invalid of [
    null,
    {},
    { ...build, version: "0.1.123;bad" },
    { ...build, installers: { aarch64: build.installers.aarch64 } },
  ])
    assert.throws(() =>
      requirePromotion({
        sourceRecord: nightly,
        build: invalid,
        actor: "maintainer",
      }),
    );
  assert.throws(() =>
    requirePromotion({
      sourceRecord: { ...nightly, channel: "stable", sourceChannel: "latest" },
      build,
      actor: "maintainer",
    }),
  );
});

test("build IDs reject whitespace, path fragments and option-like values at the boundary", () => {
  for (const buildId of ["123\n", " 123", "../123", "--123", "0"]) {
    const candidate = { ...build, buildId };
    assert.throws(() =>
      requirePromotion({
        sourceRecord: { ...nightly, buildId },
        build: candidate,
        actor: "maintainer",
      }),
    );
  }
});

test("update manifests use verified signatures and support another HTTPS storage provider", () => {
  for (const baseUrl of [
    "https://github.com/crystal-inc/crystal-releases/releases/download/stable-123",
    "https://downloads.example.com/0.1.123/",
  ]) {
    const manifest = createUpdateManifest(build, {
      kind: "static-http",
      baseUrl,
    });
    assert.deepEqual(manifest.installationPolicy, { kind: "automatic" });
    const arm = manifest.platforms["darwin-aarch64"]!;
    assert.equal(arm.signature, build.updaters.aarch64.signature);
    assert.equal(arm.sha256, build.updaters.aarch64.sha256);
    assert.equal(
      arm.url,
      `${baseUrl.replace(/\/$/u, "")}/${build.updaters.aarch64.name}`,
    );
  }
  for (const baseUrl of [
    "http://downloads.example.com",
    "https://user:password@example.com",
    "https://example.com?token=x",
    "https://example.com#fragment",
  ])
    assert.throws(
      () => createUpdateManifest(build, { kind: "static-http", baseUrl }),
      /HTTPS/,
    );
});

test("signature files are bound to the updater metadata and extra files cannot be promoted", () => {
  const tampered = structuredClone(build);
  tampered.updaters.aarch64.signature = Buffer.from(
    "different signature",
  ).toString("base64");
  assert.throws(() => verifyArtifacts(tampered, artifacts), /checksum/);
  assert.throws(
    () => verifyArtifacts(build, { ...artifacts, "private.ts": bytes }),
    /allowlist/,
  );
});
