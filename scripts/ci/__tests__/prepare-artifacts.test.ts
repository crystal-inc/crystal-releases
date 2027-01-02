import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("only verified installer, updater, signature and checksums leave the private output directory", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "crystal-artifact-test-"));
  const commit = "a".repeat(40);
  const installer = "Crystal_0.1.0_darwin-aarch64.dmg";
  const bytes = Buffer.from("test installer bytes");
  const updater = "Crystal_0.1.0_darwin-aarch64.app.tar.gz";
  const signature = Buffer.from("signature fixture").toString("base64");
  const updaterBytes = Buffer.from("signed archive");
  const key = Buffer.alloc(32, 1).toString("base64");
  const releaseEnv = {
    CRYSTAL_BUILD_KIND: "nightly",
    GITHUB_RUN_ID: "123",
    CRYSTAL_RELEASE_BUILD_ID: "123",
    CRYSTAL_RELEASE_BUILD_NUMBER: "45",
    CRYSTAL_RELEASE_NIGHTLY_NUMBER: "2",
    CRYSTAL_RELEASE_BUILD_DATE: "20270102",
    CRYSTAL_RELEASE_DECISION_PUBLIC_KEY: key,
  };
  const run = (extra: Record<string, string> = {}) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        new URL("../cli.ts", import.meta.url).pathname,
        "artifacts",
      ],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: temporary,
          CRYSTAL_RELEASE_VERSION: "0.1.0",
          CRYSTAL_SOURCE_SHA: commit,
          CRYSTAL_BUILD_ARCH: "aarch64",
          ...releaseEnv,
          ...extra,
        },
        encoding: "utf8",
      },
    );
  try {
    const source = join(temporary, "crystal-release");
    await mkdir(source);
    await writeFile(join(source, installer), bytes);
    await writeFile(join(source, "private-source.ts"), "must not be uploaded");
    await writeFile(
      join(source, "Crystal_0.1.0_darwin-aarch64.app.tar.gz"),
      updaterBytes,
    );
    await writeFile(join(source, `${updater}.sig`), signature);
    const metadata = {
      version: "0.1.0",
      architecture: "aarch64",
      appSigning: "developer-id",
      updaterSigning: "signed",
      commit,
    };
    const metadataPath = join(source, "build-aarch64.json");
    await writeFile(
      metadataPath,
      JSON.stringify({ ...metadata, commit: "b".repeat(40) }),
    );
    assert.notEqual(run().status, 0, "wrong source commit must be rejected");
    for (const invalid of [
      null,
      {},
      { ...metadata, appSigning: "adhoc" },
      { ...metadata, updaterSigning: "unsigned" },
    ]) {
      await writeFile(metadataPath, JSON.stringify(invalid));
      assert.notEqual(run().status, 0, "unexpected metadata must be rejected");
    }
    const destination = join(temporary, "crystal-public-artifacts");
    await mkdir(destination);
    await writeFile(
      join(destination, "stale-private-file.ts"),
      "must not leave CI",
    );
    await writeFile(metadataPath, JSON.stringify(metadata));
    assert.notEqual(
      run(releaseEnv).status,
      0,
      "old packages cannot become v2 releases",
    );
    await writeFile(
      metadataPath,
      JSON.stringify({
        ...metadata,
        buildId: "123",
        buildNumber: 45,
        nightlyNumber: 2,
        buildDate: "20270102",
        decisionPublicKey: key,
      }),
    );
    assert.notEqual(
      run({ ...releaseEnv, CRYSTAL_RELEASE_NIGHTLY_NUMBER: "3" }).status,
      0,
      "wrong ordinal",
    );
    assert.equal(run(releaseEnv).status, 0, "reserved identity");
    assert.notEqual(
      run({ CRYSTAL_BUILD_KIND: "preview" }).status,
      0,
      "even correctly signed packages must never enter public staging for Preview",
    );
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      (await readdir(destination)).sort(),
      [installer, updater, `${updater}.sig`, "SHA256SUMS"].sort(),
    );
    assert.equal(
      await readFile(join(destination, "SHA256SUMS"), "utf8"),
      [
        [installer, bytes],
        [updater, updaterBytes],
        [`${updater}.sig`, Buffer.from(`${signature}\n`)],
      ]
        .map(
          ([name, content]) =>
            `${createHash("sha256").update(content!).digest("hex")}  ${name}\n`,
        )
        .join(""),
    );
    await writeFile(join(source, `${updater}.sig`), "malformed signature");
    assert.notEqual(
      run().status,
      0,
      "malformed updater signature must be rejected",
    );
    await rm(join(source, `${updater}.sig`));
    assert.notEqual(
      run().status,
      0,
      "missing updater signature must be rejected",
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
