import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { preparePromotion, prepareNightly } from "../operations.ts";
import { releaseAssets } from "../channels.ts";
import { build, artifacts, nightly } from "./fixtures.ts";

test("promotion preserves artifacts and rejects modified installers, archives and signatures", async () => {
  const repository = {
    read: async () => ({ build, channel: nightly, artifacts }),
  };
  const promotion = await preparePromotion("123", "maintainer", repository);
  assert.deepEqual(promotion.build, build);
  assert.deepEqual(promotion.artifacts, artifacts);
  assert.equal(promotion.channel.channel, "stable");
  for (const asset of releaseAssets(build)) {
    await assert.rejects(
      preparePromotion("123", "maintainer", {
        read: async () => ({
          build,
          channel: nightly,
          artifacts: { ...artifacts, [asset.name]: Buffer.from("changed") },
        }),
      }),
      /checksum/,
    );
  }
  await assert.rejects(
    preparePromotion("124", "maintainer", repository),
    /different build/,
  );
});

test("nightly requires complete checksummed installer, updater and signature for both architectures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "crystal-nightly-test-"));
  const input = {
    ...build,
    buildNumber: 1,
    nightlyNumber: 1,
    buildDate: "20270102",
    decisionPublicKey: build.decisionPublicKey!,
    actor: "builder",
    directory,
  };
  try {
    for (const arch of ["aarch64", "x86_64"] as const) {
      const root = join(directory, `crystal-macos-${arch}`);
      await mkdir(root);
      const assets = releaseAssets(build).filter((asset) =>
        asset.name.includes(`darwin-${arch}.`),
      );
      for (const asset of assets)
        await writeFile(join(root, asset.name), artifacts[asset.name]!);
      await writeFile(
        join(root, "SHA256SUMS"),
        assets.map((asset) => `${asset.sha256}  ${asset.name}\n`).join(""),
      );
    }
    const result = await prepareNightly({
      ...input,
      buildNumber: 1,
      buildDate: "20270102",
      decisionPublicKey: build.decisionPublicKey!,
    });
    assert.deepEqual(result, { build, channel: nightly, artifacts });
    for (const asset of releaseAssets(build)) {
      const arch = asset.name.includes("aarch64") ? "aarch64" : "x86_64";
      await writeFile(
        join(directory, `crystal-macos-${arch}`, asset.name),
        "modified artifact",
      );
      await assert.rejects(prepareNightly(input), /checksum/);
      await writeFile(
        join(directory, `crystal-macos-${arch}`, asset.name),
        artifacts[asset.name]!,
      );
    }
    await rm(
      join(
        directory,
        "crystal-macos-x86_64",
        `${build.updaters.x86_64.name}.sig`,
      ),
    );
    await assert.rejects(prepareNightly(input));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
