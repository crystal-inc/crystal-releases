import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import {
  readFileSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReleaseCommand } from "../cli.ts";
import { GithubReleaseRepository } from "../githubReleases.ts";
import { buildRecordSchema, type ReleaseChannel } from "../channels.ts";
import { channelFiles, decisionSigner } from "../decisions.ts";
import {
  allocate,
  authorizedSources,
  planChange,
  policySchema,
  stateSchema,
  type State,
} from "../state.ts";
import { build } from "./fixtures.ts";

const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(
  keys.publicKey.export({ format: "jwk" }).x!,
  "base64url",
).toString("base64");
const pem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const signer = decisionSigner(pem, publicKey);
const start = () =>
  stateSchema.parse({
    highestStable: "1.0.19",
    minimumVersion: "1.0.0",
    blockedBuilds: [],
    allocations: [],
    nightly: { revision: 0, target: null, history: [] },
    stable: { revision: 0, target: null, history: [] },
  });
const policy = policySchema.parse({
  minimumVersion: "1.0.0",
  pairs: [
    {
      from: "102",
      to: "101",
      purpose: "rollback",
      evidenceSha256: "a".repeat(64),
    },
    {
      from: "102",
      to: "101",
      purpose: "switch",
      evidenceSha256: "b".repeat(64),
    },
  ],
});
const noApproval = { ...policy, pairs: [] };
const reserve = (
  state: State,
  id: string,
  createdAt = "2027-01-02T00:01:00Z",
) =>
  allocate(state, {
    buildId: id,
    sourceCommit: "a".repeat(40),
    createdAt,
    decisionPublicKey: publicKey,
    bump: "patch",
  });
function candidate(state: State, id: string) {
  const allocation = reserve(state, id);
  const assets = JSON.parse(
    JSON.stringify(build).replaceAll(build.version, allocation.version),
  );
  return buildRecordSchema.parse({ ...assets, ...allocation });
}
function publish(state: State, id: string, channel: ReleaseChannel) {
  return planChange(
    state,
    policy,
    { kind: "publish", channel, build: candidate(state, id) },
    id,
    state,
  ).state;
}
function staged() {
  const initial = publish(start(), "101", "nightly");
  const stable = publish(initial, "101", "stable");
  const nightly = publish(stable, "102", "nightly");
  return { initial, stable, nightly, both: publish(nightly, "102", "stable") };
}
const rollback = { kind: "rollback", channel: "stable" } as const;
test("migration leaves legacy pointers alone, reserves once by original UTC creation, and shares the next base", () => {
  const state = start();
  const first = reserve(state, "101", "2027-01-03T00:01:00+02:00");
  assert.equal(
    first.version + "-nightly." + first.buildDate + "." + first.nightlyNumber,
    "1.0.20-nightly.20270102.1",
  );
  const second = reserve(state, "102", "2027-01-04T00:00:00Z");
  assert.equal(second.version, first.version);
  assert.equal(second.buildNumber, 2);
  assert.equal(second.nightlyNumber, 2);
  assert.deepEqual(reserve(state, "101", "2027-02-01T00:00:00Z"), first);
  assert.equal(state.allocations.length, 2);
  assert.throws(() => reserve(state, "100"), /Obsolete/);
  const { both } = staged();
  assert.equal(reserve(both, "103").version, "1.0.22");
  assert.equal(reserve(both, "103").buildNumber, 3);
  assert.equal(reserve(both, "103").nightlyNumber, 1);
  assert.equal(reserve(both, "101").version, "1.0.20");
  assert.throws(() => publish(both, "101", "stable"), /obsolete/);
});

test("Stable opens a fresh Nightly series at one without resetting build order", () => {
  let state = start();
  for (const id of ["101", "102", "103"]) {
    state = publish(state, id, "nightly");
  }
  const last = reserve(state, "103");
  assert.equal(
    last.version + "-nightly." + last.buildDate + "." + last.nightlyNumber,
    "1.0.20-nightly.20270102.3",
  );
  state = publish(state, "103", "stable");
  assert.equal(state.highestStable, "1.0.20");
  const next = reserve(state, "104", "2027-01-03T00:01:00Z");
  assert.equal(
    next.version + "-nightly." + next.buildDate + "." + next.nightlyNumber,
    "1.0.21-nightly.20270103.1",
  );
  assert.equal(next.buildNumber, 4);
  const sameDay = reserve(state, "105", "2027-01-03T19:00:00Z");
  assert.equal(sameDay.nightlyNumber, 2);
});

test("shared rollback resolves only verified history, signs exact source, and preserves both high water marks", () => {
  const { both } = staged();
  const { state, changed } = planChange(both, policy, rollback, "900", both);
  assert.deepEqual(changed, ["nightly", "stable"]);
  assert.deepEqual(state.blockedBuilds, ["102"]);
  for (const name of changed) {
    assert.equal(state[name].target, "101");
    assert.equal(state[name].revision, 3);
    assert.deepEqual(authorizedSources(state, policy, name, "rollback"), [
      "102",
    ]);
  }
  assert.equal(state.highestStable, "1.0.21");
  assert.throws(() => publish(state, "102", "stable"), /Revoked/);
  assert.throws(() => publish(state, "102", "nightly"), /Revoked/);
  assert.throws(
    () => planChange(state, policy, rollback, "900", both),
    /after dispatch/,
  );
  const next = reserve(state, "103");
  assert.equal(next.version, "1.0.22");
  assert.equal(next.buildNumber, 3);
});

test("a healthy other channel is left alone and a reviewed switch can be enabled by renewal", () => {
  const { nightly } = staged();
  const renewed = planChange(
    nightly,
    policy,
    { kind: "renew" },
    "800",
    nightly,
  ).state;
  assert.equal(renewed.stable.target, "101");
  assert.deepEqual(authorizedSources(renewed, policy, "stable", "switch"), [
    "102",
  ]);
  assert.deepEqual(
    authorizedSources(renewed, noApproval, "stable", "switch"),
    [],
  );
  assert.equal(renewed.nightly.fallback?.evidenceSha256, "a".repeat(64));
  const result = planChange(
    nightly,
    policy,
    { kind: "rollback", channel: "nightly" },
    "900",
    nightly,
  );
  assert.deepEqual(result.changed, ["nightly"]);
  assert.deepEqual(result.state.stable, nightly.stable);
  assert.equal(result.state.nightly.target, "101");
  assert.deepEqual(
    authorizedSources(result.state, policy, "stable", "switch"),
    [],
  );
  const next = reserve(result.state, "103");
  assert.equal(next.version, "1.0.21");
  assert.equal(next.nightlyNumber, 2);
  assert.equal(next.buildNumber, 3);
});

test("no tested pair, missing channel history or a raised floor pauses only unsafe offers", () => {
  const { both } = staged();
  for (const rules of [noApproval, { ...policy, minimumVersion: "1.0.21" }]) {
    const { state } = planChange(both, rules, rollback, "900", both);
    assert.equal(state.stable.target, null);
    assert.equal(state.nightly.target, null);
    const files = channelFiles(state, rules, "stable", null, signer, 1);
    const stopped = JSON.parse(files["channels/stable-v2.json"]!);
    assert.deepEqual(Object.keys(stopped), ["decision", "decisionSignature"]);
    assert.equal(
      JSON.parse(Buffer.from(stopped.decision, "base64").toString()).target,
      null,
    );
    assert.deepEqual(JSON.parse(files["channels/stable.json"]!), {
      schemaVersion: 1,
      channel: "stable",
      stopped: true,
    });
    assert.throws(
      () => planChange(state, rules, rollback, "900", state),
      /No active/,
    );
  }
  both.stable.history = ["102"];
  const { state } = planChange(both, policy, rollback, "900", both);
  assert.equal(state.stable.target, null);
  assert.equal(state.nightly.target, "101");
});

test("decision binds exact architecture manifests, channel, revision, expiry and build identity", () => {
  const { both } = staged();
  const { state } = planChange(both, policy, rollback, "900", both);
  const target = candidate(state, "101");
  const files = channelFiles(state, policy, "stable", target, signer, 100);
  const manifest = JSON.parse(files["channels/stable-v2.json"]!);
  const bytes = Buffer.from(manifest.decision, "base64");
  const data = JSON.parse(bytes.toString());
  assert.equal(data.schemaVersion, 2);
  assert.equal(data.channel, "stable");
  assert.equal(data.revision, 3);
  assert.equal(data.issuedAt, 100);
  assert.equal(data.expiresAt, 100 + 7 * 86400);
  assert.equal(data.target.buildId, "101");
  assert.equal(data.target.buildNumber, 1);
  assert.equal(data.target.nightlyNumber, 1);
  assert.deepEqual(data.target.platforms, manifest.platforms);
  assert.equal(manifest.version, data.target.version);
  assert.deepEqual(data.rollbackFrom, ["102"]);
  assert.deepEqual(data.blockedBuilds, ["102"]);
  const sig = Buffer.from(manifest.decisionSignature, "base64");
  assert.equal(sig.length, 64);
  assert.ok(verify(null, bytes, keys.publicKey, sig));
  bytes[10] ^= 1;
  assert.ok(!verify(null, bytes, keys.publicKey, sig));
  for (const mismatch of [
    { sourceCommit: "2".repeat(40) },
    { nightlyNumber: 3 },
    { buildDate: "20270107" },
  ]) {
    assert.throws(
      () =>
        channelFiles(
          state,
          policy,
          "stable",
          { ...target, ...mismatch },
          signer,
          100,
        ),
      /Unsafe/,
    );
  }
  assert.throws(
    () => decisionSigner(pem, Buffer.alloc(32).toString("base64")),
    /match/,
  );
  assert.throws(
    () =>
      channelFiles(
        state,
        policy,
        "stable",
        { ...target, buildNumber: 2 },
        signer,
        100,
      ),
    /Unsafe/,
  );
  assert.throws(
    () =>
      channelFiles(
        state,
        policy,
        "stable",
        candidate(state, "102"),
        signer,
        100,
      ),
    /mismatch/,
  );
});

test("checked-in policy and ledger remain parseable after every publication", () => {
  stateSchema.parse(JSON.parse(readFileSync("channels/state.json", "utf8")));
  policySchema.parse(JSON.parse(readFileSync("channels/policy.json", "utf8")));
});

test("an older reservation cannot overtake promotion or a newer Nightly, even after rollback", () => {
  const first = publish(start(), "101", "nightly");
  const late = candidate(first, "102");
  const newer = publish(first, "103", "nightly");
  const pending = { kind: "publish", channel: "nightly", build: late } as const;
  assert.throws(
    () => planChange(newer, policy, pending, "102", first),
    /Obsolete Nightly/,
  );
  const promoted = publish(newer, "101", "stable");
  assert.throws(
    () => planChange(promoted, policy, pending, "102", first),
    /obsolete/,
  );
  assert.throws(() => publish(promoted, "103", "stable"), /obsolete/);
  const withdrawn = planChange(
    promoted,
    noApproval,
    rollback,
    "900",
    promoted,
  ).state;
  assert.throws(
    () => planChange(withdrawn, policy, pending, "102", first),
    /obsolete/,
  );
  assert.equal(withdrawn.nightly.target, "103");
  const next = reserve(withdrawn, "104");
  assert.deepEqual(
    [next.version, next.nightlyNumber, next.buildNumber],
    ["1.0.21", 1, 4],
  );
});

test("withdrawing Stable removes that fallback from a healthy Nightly without republishing it", () => {
  const { both } = staged();
  const rules = {
    ...policy,
    pairs: [
      ...policy.pairs,
      { ...policy.pairs[0]!, from: "103", to: "102" },
      { ...policy.pairs[0]!, from: "103", to: "101" },
    ],
  };
  const source = planChange(
    both,
    rules,
    { kind: "publish", channel: "nightly", build: candidate(both, "103") },
    "103",
    both,
  ).state;
  assert.equal(source.nightly.fallback?.to, "102");
  const { state, changed } = planChange(source, rules, rollback, "900", source);
  assert.deepEqual(changed, ["stable"]);
  assert.equal(state.nightly.revision, source.nightly.revision);
  assert.equal(state.nightly.target, "103");
  assert.equal(state.nightly.fallback?.to, "101");
  const next = planChange(
    state,
    rules,
    { kind: "rollback", channel: "nightly" },
    "901",
    state,
  );
  assert.equal(next.state.nightly.target, "101");
  assert.deepEqual(next.state.blockedBuilds, ["102", "103"]);
  assert.throws(
    () => planChange(next.state, rules, rollback, "900", source),
    /after dispatch/,
  );
});

test("an inconsistent fallback pauses Nightly and a failed notification rerun keeps the same withdrawal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "crystal-rollback-"));
  const cwd = process.cwd();
  const env = process.env;
  t.after(() => {
    process.env = env;
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.env = {
    PATH: dir,
    GITHUB_REF: "refs/heads/main",
    GITHUB_ACTOR: "operator",
    GITHUB_RUN_ID: "900",
    GH_TOKEN: "fixture",
    GITHUB_SHA: "dispatch",
    GITHUB_STEP_SUMMARY: "summary",
    CRYSTAL_RELEASE_DECISION_PUBLIC_KEY: publicKey,
    CRYSTAL_RELEASE_DECISION_PRIVATE_KEY: pem,
    CRYSTAL_RELEASE_NOTIFY_URL: "https://api.example/notify",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://issuer.example/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
  };
  writeFileSync(
    "git",
    '#!/bin/sh\ncase "$1" in\nshow) /bin/cat dispatch.json;;\nrev-parse) echo head;;\n*) exit 1;;\nesac\n',
    { mode: 0o755 },
  );
  const { nightly } = staged();
  mkdirSync("channels/builds", { recursive: true });
  writeFileSync("dispatch.json", JSON.stringify(nightly));
  writeFileSync("channels/state.json", JSON.stringify(nightly));
  writeFileSync("channels/policy.json", JSON.stringify(policy));
  writeFileSync(
    "channels/builds/101.json",
    JSON.stringify({ ...candidate(nightly, "101"), buildNumber: 7 }),
  );
  const repo = GithubReleaseRepository.prototype;
  t.mock.method(repo, "verifyTarget", async () => {});
  let commits = 0;
  t.mock.method(
    repo,
    "commit",
    async (head: string, _message: string, files: Record<string, string>) => {
      assert.equal(head, "head");
      assert.equal(files["channels/stable.json"], undefined);
      for (const [path, data] of Object.entries(files))
        writeFileSync(path, data);
      commits++;
      return "new-head";
    },
  );
  let offline = true;
  t.mock.method(
    globalThis,
    "fetch",
    async (url: URL | string, init?: RequestInit) => {
      if (String(url).startsWith("https://issuer.example/"))
        return offline
          ? new Response(null, { status: 503 })
          : Response.json({ value: "jwt" });
      if (init?.method === "POST") return Response.json({ revision: 3 });
      return new Response(readFileSync("channels/nightly-v2.json", "utf8"));
    },
  );
  const rerun = () =>
    createReleaseCommand().parseAsync(["rollback-nightly"], { from: "user" });
  await assert.rejects(rerun(), /Incomplete distribution/);
  const saved = readFileSync("channels/state.json", "utf8");
  const state = stateSchema.parse(JSON.parse(saved));
  assert.deepEqual(state.blockedBuilds, ["102"]);
  assert.equal(state.nightly.target, null);
  assert.equal(state.nightly.pausedAt, 3);
  assert.equal(state.stable.target, "101");
  offline = false;
  await assert.rejects(rerun(), /corrective build/);
  assert.equal(readFileSync("channels/state.json", "utf8"), saved);
  assert.equal(commits, 1);
});
