import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runCiCli } from "../cli.ts";
import { createPreviewDraft, uploadPreviewInstaller } from "../preview.ts";

const identity = { run: "973", attempt: "2", commit: "a".repeat(40) };
const draft = {
  id: 342,
  html_url:
    "https://github.com/crystal-inc/crystal-releases/releases/tag/untagged-fixture",
  tag_name: "preview-973-2",
  name: `Crystal Preview · ${identity.commit} · run 973.2`,
  draft: true,
  prerelease: true,
  assets: [],
};
const releases =
  "https://api.github.com/repos/crystal-inc/crystal-releases/releases";
const dmg = Buffer.from("signed, notarized Preview DMG");
const metadata = {
  commit: identity.commit,
  version: "0.1.0",
  appSigning: "developer-id",
  updaterSigning: "unsigned",
  variant: "preview",
  identifier: "com.crystal.design.preview",
};

async function fixture(t: TestContext, arch = "aarch64") {
  const directory = await mkdtemp(join(tmpdir(), "crystal-preview-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const name = `Crystal_Preview_0.1.0_darwin-${arch}.dmg`;
  const manifest = join(directory, `build-${arch}.json`);
  await writeFile(
    manifest,
    JSON.stringify({ ...metadata, architecture: arch }),
  );
  await writeFile(join(directory, name), dmg);
  await writeFile(join(directory, "private.txt"), "never upload");
  const input = { ...identity, arch, directory, draftId: "342" };
  const asset = {
    name,
    state: "uploaded",
    digest: `sha256:${createHash("sha256").update(dmg).digest("hex")}`,
    size: dmg.length,
  };
  return { input, asset, manifest };
}

test("creates one isolated draft without a tag push, channel update, or publication", async () => {
  const result = await createPreviewDraft(
    identity,
    "token",
    async (url, options) => {
      assert.equal(url, releases);
      assert.equal(options?.method, "POST");
      const payload = JSON.parse(String(options?.body));
      assert.match(payload.body, /Do not publish/u);
      assert.deepEqual(payload, {
        tag_name: draft.tag_name,
        name: draft.name,
        target_commitish: "main",
        draft: true,
        prerelease: true,
        make_latest: "false",
        body: payload.body,
      });
      return Response.json(draft);
    },
  );
  assert.deepEqual(result, { id: draft.id, link: draft.html_url });
  const untrusted = await createPreviewDraft(identity, "token", async () =>
    Response.json({ ...draft, html_url: "https://example.com/untrusted" }),
  );
  assert.equal(
    untrusted.link,
    "https://github.com/crystal-inc/crystal-releases/releases",
  );
  for (const change of [
    { draft: false },
    { tag_name: "nightly-973" },
    { assets: [{}] },
  ]) {
    await assert.rejects(
      createPreviewDraft(identity, "token", async () =>
        Response.json({ ...draft, ...change }),
      ),
    );
  }
});

for (const arch of ["aarch64", "x86_64"]) {
  test(`uploads only the ${arch} DMG by draft ID and checks its digest`, async (t) => {
    const { input, asset } = await fixture(t, arch);
    const calls: string[] = [];
    await uploadPreviewInstaller(input, "token", async (url, options) => {
      const method = options?.method ?? "GET";
      calls.push(method);
      assert.equal(options?.redirect, "error");
      if (method === "POST") {
        assert.equal(
          url,
          `https://uploads.github.com/repos/crystal-inc/crystal-releases/releases/342/assets?name=${asset.name}`,
        );
        assert.deepEqual(options?.body, dmg);
        return Response.json(asset);
      }
      assert.equal(url, `${releases}/342`);
      return Response.json({
        ...draft,
        assets: calls.length > 1 ? [asset] : [],
      });
    });
    assert.deepEqual(calls, ["GET", "POST", "GET"]);
  });
}

test("refuses a published, wrong, contaminated, or changed draft without writing", async (t) => {
  const { input, asset } = await fixture(t);
  for (const change of [
    { draft: false },
    { prerelease: false },
    { tag_name: "preview-973-1" },
    { name: "different source" },
    { id: 123 },
    { assets: [{ ...asset, name: "some-updater.tar.gz" }] },
    { assets: [{ ...asset, digest: "sha256:wrong" }] },
    { assets: [{ ...asset, state: "starter" }] },
  ]) {
    let calls = 0;
    await assert.rejects(
      uploadPreviewInstaller(input, "token", async (_, options) => {
        calls++;
        assert.equal(options?.method, undefined);
        return Response.json({ ...draft, ...change });
      }),
    );
    assert.equal(calls, 1);
  }
});

test("rejects older or mismatched source metadata and an empty DMG before contacting GitHub", async (t) => {
  const { input, manifest, asset } = await fixture(t);
  let calls = 0;
  const upload = () =>
    uploadPreviewInstaller(input, "token", async () => {
      calls++;
      return Response.json(draft);
    });
  for (const change of [
    { variant: undefined, identifier: undefined },
    { variant: "production" },
    { identifier: "com.crystal.design" },
    { appSigning: "adhoc" },
    { updaterSigning: "signed" },
    { commit: "b".repeat(40) },
    { version: "1.0.0" },
    { architecture: "x86_64" },
  ]) {
    await writeFile(
      manifest,
      JSON.stringify({ ...metadata, architecture: input.arch, ...change }),
    );
    await assert.rejects(upload());
  }
  await writeFile(
    manifest,
    JSON.stringify({ ...metadata, architecture: input.arch }),
  );
  await writeFile(join(input.directory, asset.name), "");
  await assert.rejects(upload());
  assert.equal(calls, 0);
});

test("prepares a single pinned Preview without channel files or a signing configuration", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "crystal-preview-request-"));
  const cwd = process.cwd();
  const env = process.env;
  t.after(async () => {
    process.env = env;
    process.chdir(cwd);
    await rm(directory, { force: true, recursive: true });
  });
  process.chdir(directory);
  const event = join(directory, "event.json");
  const output = join(directory, "output");
  const summary = join(directory, "summary");
  await writeFile(event, JSON.stringify({ inputs: { build_kind: "preview" } }));
  process.env = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_EVENT_PATH: event,
    GITHUB_RUN_ID: identity.run,
    GITHUB_RUN_ATTEMPT: identity.attempt,
    SOURCE_READ_TOKEN: "read-only",
    CHANNEL_TOKEN: "draft-only",
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  };
  const helper = "b".repeat(40);
  const responses = [
    { name: "main", protected: true, commit: { sha: identity.commit } },
    {
      sha: helper,
      submodule_git_url: "git@github.com:crystal-inc/crystal-server.git",
    },
    { sha: helper },
    draft,
  ];
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      const isDraft = url === releases;
      assert.equal(
        new Headers(options.headers).get("Authorization"),
        isDraft ? "Bearer draft-only" : "Bearer read-only",
      );
      calls.push(`${options.method ?? "GET"} ${url}`);
      return Response.json(responses.shift());
    },
  );
  await runCiCli(["request"]);
  const source = "https://api.github.com/repos/crystal-inc/crystal";
  assert.deepEqual(calls, [
    `GET ${source}/branches/main`,
    `GET ${source}/contents/.private/crystal-server?ref=${identity.commit}`,
    `GET ${source}-server/commits/${helper}`,
    `POST ${releases}`,
  ]);
  assert.equal(
    await readFile(output, "utf8"),
    `commit=${identity.commit}\nkind=preview\nversion=0.1.0\npreview_id=342\npreview_attempt=2\nreview=false\n`,
  );
  const message = await readFile(summary, "utf8");
  assert.match(message, new RegExp(identity.commit));
  assert.ok(message.includes(`](${draft.html_url})`));
});
