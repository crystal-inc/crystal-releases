import assert from "node:assert/strict";
import test from "node:test";
import { parseBuildRequest, resolveBuildRequest } from "../cli.ts";

const commit = "a".repeat(40);
const helper = "b".repeat(40);
const manual = {
  inputs: { source_ref: "refs/heads/codex/native-release-ci" },
};
const dispatch = {
  action: "crystal-native-build",
  sender: { type: "Bot", login: "crystal-release-publisher[bot]" },
  client_payload: {
    source_repository: "crystal-inc/crystal",
    build_kind: "test",
    source_sha: commit,
    version: "0.1.0",
  },
};

test("maintainer reference is resolved once before both architecture builds", async () => {
  const calls: string[] = [];
  const responses = [
    {
      name: "codex/native-release-ci",
      protected: true,
      commit: { sha: commit },
    },
    {
      sha: helper,
      submodule_git_url: "git@github.com:crystal-inc/crystal-server.git",
    },
    { sha: helper },
  ];
  const result = await resolveBuildRequest(
    parseBuildRequest("workflow_dispatch", manual),
    "test-token",
    async (url, options) => {
      calls.push(url);
      assert.equal(options.headers.Authorization, "Bearer test-token");
      return { ok: true, json: async () => responses.shift() };
    },
  );
  assert.deepEqual(result, { commit, kind: "preview" });
  assert.match(calls[0], /branches\/codex%2Fnative-release-ci$/u);
  assert.equal(calls.length, 3);
  assert.match(calls[1], new RegExp(`ref=${commit}$`));
  assert.match(calls[2], new RegExp(`/crystal-server/commits/${helper}$`));
});

test("only the configured App can dispatch private source commits", () => {
  assert.deepEqual(
    parseBuildRequest(
      "repository_dispatch",
      dispatch,
      "crystal-release-publisher",
    ),
    { sourceRef: "main", expectedCommit: commit, kind: "preview" },
  );
  for (const event of [
    {
      ...dispatch,
      sender: { type: "User", login: "crystal-release-publisher[bot]" },
    },
    { ...dispatch, sender: { type: "Bot", login: "other-app[bot]" } },
    {
      ...dispatch,
      client_payload: {
        ...dispatch.client_payload,
        source_repository: "someone/fork",
      },
    },
    {
      ...dispatch,
      client_payload: { ...dispatch.client_payload, source_sha: "main" },
    },
  ])
    assert.throws(() =>
      parseBuildRequest(
        "repository_dispatch",
        event,
        "crystal-release-publisher",
      ),
    );
  assert.throws(() => parseBuildRequest("pull_request", manual));
});

test("Preview accepts only branch names", () => {
  for (const source_ref of [
    "",
    "--upload-pack=bad",
    "refs/tags/v1",
    "refs/pull/42/head",
    commit,
    "main\nother",
    "main\n",
    "../main",
    "main$(id)",
    "https://github.com/other/repo",
    "main?ref=other",
  ])
    assert.throws(() =>
      parseBuildRequest("workflow_dispatch", {
        inputs: { ...manual.inputs, source_ref },
      }),
    );
});

test("Preview rejects unprotected branches, renamed branches and bot commits outside main", async () => {
  for (const [sourceRef, expectedCommit, branch] of [
    [
      "other",
      undefined,
      { name: "other", protected: false, commit: { sha: commit } },
    ],
    [
      "main",
      undefined,
      { name: "other", protected: true, commit: { sha: commit } },
    ],
    [
      "main",
      helper,
      { name: "main", protected: true, commit: { sha: commit } },
    ],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      resolveBuildRequest(
        { kind: "preview", sourceRef, expectedCommit },
        "token",
        async () => {
          calls++;
          return { ok: true, json: async () => branch };
        },
      ),
    );
    assert.equal(calls, 1);
  }
});

test("source access errors never include a private API response body", async () => {
  await assert.rejects(
    resolveBuildRequest(
      { sourceRef: "main", kind: "preview" },
      "test-token",
      async () => ({
        ok: false,
        status: 403,
        json: async () => {
          throw new Error("PRIVATE SOURCE");
        },
      }),
    ),
    { message: "Private source access failed (HTTP 403)" },
  );
});

test("helper must be the expected repository and accessible pinned commit", async () => {
  for (const repository of ["git@github.com:someone/other.git", undefined]) {
    const responses = [
      { name: "main", protected: true, commit: { sha: commit } },
      { sha: helper, submodule_git_url: repository },
    ];
    await assert.rejects(
      resolveBuildRequest(
        { sourceRef: "main", kind: "preview" },
        "test-token",
        async () => ({ ok: true, json: async () => responses.shift() }),
      ),
      /unexpected helper/,
    );
  }
});

test("scheduled nightly defaults to patch and does not need a typed installer version", () => {
  const request = parseBuildRequest(
    "repository_dispatch",
    {
      ...dispatch,
      client_payload: {
        source_repository: "crystal-inc/crystal",
        source_sha: commit,
        build_kind: "nightly",
      },
    },
    "crystal-release-publisher",
  );
  assert.deepEqual(request, {
    sourceRef: commit,
    kind: "nightly",
    bump: "patch",
  });
});

test("nightly rejects an unsupported bump before resolving source", () => {
  for (const bump of ["", "auto", "patch\n", "1.0.0", "patch;id"])
    assert.throws(() =>
      parseBuildRequest(
        "repository_dispatch",
        {
          ...dispatch,
          client_payload: {
            ...dispatch.client_payload,
            build_kind: "nightly",
            bump,
          },
        },
        "crystal-release-publisher",
      ),
    );
});

test("manual builds default to Preview without allocating or accepting a public version", () => {
  for (const build_kind of [undefined, "test", "preview"]) {
    assert.deepEqual(
      parseBuildRequest("workflow_dispatch", {
        inputs: { build_kind, version: "9.9.9", bump: "major" },
      }),
      { sourceRef: "main", kind: "preview" },
    );
  }
  for (const bump of [undefined, "patch", "minor", "major"]) {
    assert.deepEqual(
      parseBuildRequest("workflow_dispatch", {
        inputs: { source_ref: "main", build_kind: "nightly", bump },
      }),
      { sourceRef: "main", kind: "nightly", bump: bump ?? "patch" },
    );
  }
  for (const inputs of [
    { source_ref: "main", build_kind: "stable", version: "0.1.0" },
    { source_ref: "main", build_kind: "nightly", bump: "invalid" },
    { source_ref: "main", build_kind: "nightly", bump: "" },
    { source_ref: "../main", build_kind: "nightly" },
  ])
    assert.throws(() => parseBuildRequest("workflow_dispatch", { inputs }));
  assert.throws(() =>
    parseBuildRequest(
      "repository_dispatch",
      {
        ...dispatch,
        client_payload: { ...dispatch.client_payload, build_kind: "stable" },
      },
      "crystal-release-publisher",
    ),
  );
});
