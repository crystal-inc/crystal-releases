import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createUpdateManifest, releaseAssets } from "../channels.ts";
import { GithubReleaseRepository } from "../githubReleases.ts";

import { build, artifacts, nightly as channel } from "./fixtures.ts";

for (const corrupt of [false, true])
  test(`publication validates server checksums before exposing releases and channel pointers (${corrupt ? "corrupt" : "valid"})`, async () => {
    const writes: { path: string; body: unknown }[] = [];
    let created = false;
    let manifest: Record<string, unknown> | undefined;
    let assets: { name: string; size: number; digest: string }[] = [];
    const repository = new GithubReleaseRepository("test-token", {
      gh: (args) => {
        if (args.includes("create")) {
          const notes = args[args.indexOf("--notes") + 1]!;
          assert.match(notes, /Developer ID signed/u);
          assert.match(notes, /notarized by Apple/u);
          assert.doesNotMatch(notes, /Ad-hoc|not configured/u);
          created = true;
        }
        if (args.includes("upload")) {
          assert.equal(args.includes("--clobber"), false);
          assets = args.slice(args.indexOf("--repo") + 2).map((path) => {
            const file = readFileSync(path);
            if (path.endsWith("/latest.json"))
              manifest = JSON.parse(file.toString("utf8"));
            return {
              name: path.split("/").at(-1)!,
              size: file.length,
              digest: `sha256:${corrupt ? "0".repeat(64) : createHash("sha256").update(file).digest("hex")}`,
            };
          });
        }
      },
      fetch: async (url, options) => {
        if (String(url).endsWith("/graphql"))
          return Response.json({
            data: {
              repository: {
                release: created
                  ? { databaseId: 1, tagName: "nightly-123" }
                  : null,
              },
            },
          });
        const path = String(url).split("crystal-releases/")[1]!;
        if (options?.method === "GET") {
          if (path.startsWith("contents/") || !created)
            return new Response(null, { status: 404 });
          return Response.json({
            id: 1,
            draft: true,
            prerelease: false,
            tag_name: "nightly-123",
            assets,
          });
        }
        const body = JSON.parse(String(options?.body));
        writes.push({ path, body });
        return Response.json({});
      },
    });
    const publish = repository.publish(build, channel, artifacts);
    if (corrupt) {
      await assert.rejects(publish);
      assert.equal(writes.length, 0);
    } else {
      await publish;
      assert.equal(writes[0]?.path, "releases/1");
      assert.deepEqual(writes[0]?.body, {
        draft: false,
        prerelease: true,
        make_latest: "false",
      });
      assert.equal(writes.length, 1);
      assert.equal(manifest?.version, build.version);
      assert.deepEqual(manifest?.installationPolicy, { kind: "automatic" });
      for (const [arch, updater] of Object.entries(build.updaters)) {
        assert.equal(
          (
            manifest!.platforms as Record<
              string,
              { signature: string; url: string }
            >
          )[`darwin-${arch}`].signature,
          updater.signature,
        );
        assert.equal(
          (
            manifest!.platforms as Record<
              string,
              { signature: string; url: string }
            >
          )[`darwin-${arch}`].url,
          `https://github.com/crystal-inc/crystal-releases/releases/download/nightly-123/${updater.name}`,
        );
      }
    }
  });

for (const changed of [false, true])
  test(`interrupted draft uploads resume only matching assets (${changed ? "changed" : "matching"})`, async () => {
    const initial = Buffer.from(`${JSON.stringify(build, null, 2)}\n`);
    const assets = [
      {
        name: "build.json",
        size: initial.length,
        digest: `sha256:${changed ? "0".repeat(64) : createHash("sha256").update(initial).digest("hex")}`,
      },
    ];
    const writes: string[] = [];
    const uploaded: string[] = [];
    const repository = new GithubReleaseRepository("test-token", {
      gh: (args) => {
        assert.equal(args.includes("create"), false);
        assert.equal(args.includes("--clobber"), false);
        assert.equal(args.includes("upload"), true);
        for (const path of args.slice(args.indexOf("--repo") + 2)) {
          const file = readFileSync(path);
          const name = path.split("/").at(-1)!;
          uploaded.push(name);
          assets.push({
            name,
            size: file.length,
            digest: `sha256:${createHash("sha256").update(file).digest("hex")}`,
          });
        }
      },
      fetch: async (url, options) => {
        if (String(url).endsWith("/graphql"))
          return Response.json({
            data: {
              repository: {
                release: { databaseId: 1, tagName: "nightly-123" },
              },
            },
          });
        const path = String(url).split("crystal-releases/")[1]!;
        if (options?.method === "GET") {
          if (path.startsWith("contents/"))
            return new Response(null, { status: 404 });
          assert.equal(path, "releases/1");
          return Response.json({
            id: 1,
            draft: true,
            prerelease: false,
            tag_name: "nightly-123",
            assets,
          });
        }
        writes.push(path);
        return Response.json({});
      },
    });
    const publish = repository.publish(build, channel, artifacts);
    if (changed) {
      await assert.rejects(publish);
      assert.deepEqual(uploaded, []);
      assert.deepEqual(writes, []);
    } else {
      await publish;
      assert.equal(uploaded.length, 9);
      assert.equal(uploaded.includes("build.json"), false);
      assert.deepEqual(writes, ["releases/1"]);
    }
  });

test("a published release is verified again and never overwritten on retry", async () => {
  const writes: string[] = [];
  const manifest = Buffer.from(
    JSON.stringify(
      createUpdateManifest(build, {
        kind: "static-http",
        baseUrl:
          "https://github.com/crystal-inc/crystal-releases/releases/download/nightly-123",
      }),
      null,
      2,
    ) + "\n",
  );
  const assets = releaseAssets(build).map((asset) => ({
    name: asset.name,
    size: asset.size,
    digest: "sha256:" + asset.sha256,
  }));
  assets.push({
    name: "latest.json",
    size: manifest.length,
    digest: "sha256:" + createHash("sha256").update(manifest).digest("hex"),
  });
  const repository = new GithubReleaseRepository("test-token", {
    gh: (args) => {
      assert.equal(args[1], "download");
      const directory = args[args.indexOf("--dir") + 1]!;
      const patterns = args.flatMap((arg, index) =>
        arg === "--pattern" ? [args[index + 1]!] : [],
      );
      for (const name of patterns) {
        const content =
          name === "build.json"
            ? `${JSON.stringify(build)}\n`
            : name === "channel.json"
              ? `${JSON.stringify(channel)}\n`
              : artifacts[name]!;
        writeFileSync(join(directory, name), content);
      }
    },
    fetch: async (url, options) => {
      if (String(url).endsWith("/graphql"))
        return Response.json({
          data: {
            repository: { release: { databaseId: 1, tagName: "nightly-123" } },
          },
        });
      const path = String(url).split("crystal-releases/")[1]!;
      if (options?.method === "GET") {
        if (path.startsWith("contents/"))
          return new Response(null, { status: 404 });
        return Response.json({
          id: 1,
          draft: false,
          prerelease: true,
          tag_name: "nightly-123",
          assets,
        });
      }
      writes.push(path);
      return Response.json({});
    },
  });
  await repository.publish(build, channel, artifacts);
  assets.pop();
  await assert.rejects(
    repository.publish(build, channel, artifacts),
    /approved assets/,
  );
  assert.deepEqual(writes, []);
});

test("a file transfer leaves the event loop free to notice closed connections", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "crystal-gh-"));
  const path = process.env.PATH;
  let turns = 0;
  const timer = setInterval(() => turns++, 20);
  t.after(() => {
    clearInterval(timer);
    process.env.PATH = path;
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(join(directory, "gh"), "#!/bin/sh\nsleep 0.5\nexit 3\n", {
    mode: 0o755,
  });
  process.env.PATH = `${directory}${delimiter}${path}`;
  const repository = new GithubReleaseRepository("test-token", {
    fetch: async (url) =>
      String(url).endsWith("/graphql")
        ? Response.json({
            data: {
              repository: {
                release: { databaseId: 1, tagName: "nightly-123" },
              },
            },
          })
        : Response.json({
            id: 1,
            draft: false,
            prerelease: true,
            tag_name: "nightly-123",
            assets: [],
          }),
  });
  await assert.rejects(repository.read("nightly", "123"));
  assert.ok(turns > 5, `the event loop turned ${turns} times`);
});

test("one expected-head mutation commits both decisions and revocations, rejecting races", async () => {
  const files = {
    "channels/stable-v2.json": "stable",
    "channels/nightly-v2.json": "nightly",
    "channels/state.json": "revocations",
  };
  for (const conflict of [true, false]) {
    let calls = 0;
    const repo = new GithubReleaseRepository("test", {
      fetch: async (url, options) => {
        calls++;
        assert.ok(String(url).endsWith("/graphql"));
        const {
          variables: { input },
        } = JSON.parse(String(options?.body));
        assert.equal(input.expectedHeadOid, "a".repeat(40));
        assert.equal(input.branch.branchName, "main");
        assert.deepEqual(
          input.fileChanges.additions,
          Object.entries(files).map(([path, value]) => ({
            path,
            contents: Buffer.from(value).toString("base64"),
          })),
        );
        return Response.json(
          conflict
            ? { errors: [{ message: "head moved" }] }
            : { data: { createCommitOnBranch: { commit: { oid: "new" } } } },
        );
      },
    });
    const commit = repo.commit("a".repeat(40), "publish", files);
    if (conflict) await assert.rejects(commit);
    else assert.equal(await commit, "new");
    assert.equal(calls, 1);
  }
});

test("GitHub Latest moves to the verified old tag, never a changed manifest or extra installer", async () => {
  const tag = "stable-123";
  const manifest = Buffer.from(
    JSON.stringify(
      createUpdateManifest(build, {
        kind: "static-http",
        baseUrl:
          "https://github.com/crystal-inc/crystal-releases/releases/download/stable-123",
      }),
      null,
      2,
    ) + "\n",
  );
  for (const variant of ["valid", "changed", "extra"]) {
    const assets = releaseAssets(build).map((asset) => ({
      name: asset.name,
      size: asset.size,
      digest: "sha256:" + asset.sha256,
    }));
    assets.push({
      name: "latest.json",
      size: manifest.length,
      digest:
        "sha256:" +
        createHash("sha256")
          .update(variant === "changed" ? "different" : manifest)
          .digest("hex"),
    });
    if (variant === "extra")
      assets.push({ ...assets[0]!, name: "different.dmg" });
    const selected = {
      id: 1,
      tag_name: tag,
      prerelease: false,
      draft: false,
      assets,
    };
    let patches = 0;
    const repo = new GithubReleaseRepository("test", {
      fetch: async (url, options) => {
        const endpoint = String(url);
        if (endpoint.endsWith("/graphql"))
          return Response.json({
            data: { repository: { release: { databaseId: 1, tagName: tag } } },
          });
        if (endpoint.endsWith("/releases/latest"))
          return Response.json(
            patches ? selected : { ...selected, id: 2, tag_name: "stable-456" },
          );
        assert.ok(endpoint.endsWith("/releases/1"));
        if (options?.method === "PATCH") {
          assert.deepEqual(JSON.parse(String(options.body)), {
            make_latest: "true",
          });
          patches++;
        }
        return Response.json(selected);
      },
    });
    if (variant === "valid") {
      await repo.setLatest(build, 3);
      await repo.setLatest(build, 3);
      assert.equal(patches, 1);
    } else {
      await assert.rejects(repo.setLatest(build, 3));
      assert.equal(patches, 0);
    }
  }
});

test("paused GitHub Latest has no assets and can be reconciled in place", async () => {
  const notice = {
    id: 2,
    tag_name: "stable-paused-7",
    prerelease: false,
    draft: false,
    assets: [],
  };
  let creates = 0;
  const repo = new GithubReleaseRepository("test", {
    fetch: async (url, options) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/graphql"))
        return Response.json({
          data: {
            repository: {
              release: creates
                ? { databaseId: 2, tagName: notice.tag_name }
                : null,
            },
          },
        });
      if (endpoint.endsWith("/releases")) {
        assert.equal(options?.method, "POST");
        assert.equal(JSON.parse(String(options.body)).make_latest, "true");
        creates++;
      } else
        assert.ok(
          endpoint.endsWith("/latest") || endpoint.endsWith("/releases/2"),
        );
      return Response.json(notice);
    },
  });
  await repo.setLatest(null, 7);
  await repo.setLatest(null, 7);
  assert.equal(creates, 1);
});
