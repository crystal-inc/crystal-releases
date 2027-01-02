import assert from "node:assert/strict";
import test from "node:test";
import { createReleaseCommand } from "../cli.ts";

test("CLI exposes two one-action rollbacks and direct promotion only", async () => {
  for (const [args, expected] of [
    [["promote"], ["promote", undefined]],
    [
      ["promote", "--build", "123"],
      ["promote", "123"],
    ],
    [["rollback-stable"], ["rollback-stable", undefined]],
    [["rollback-nightly"], ["rollback-nightly", undefined]],
    [["renew"], ["renew", undefined]],
  ] as const) {
    let calls = 0;
    await createReleaseCommand(async (operation, id) => {
      calls++;
      assert.deepEqual([operation, id], expected);
    }).parseAsync([...args], { from: "user" });
    assert.equal(calls, 1);
  }
});

test("CLI rejects invalid arguments before accessing credentials or a release repository", async () => {
  let connections = 0;
  const command = createReleaseCommand(() => {
    connections++;
    throw new Error("Must not connect");
  });
  for (const rawArgs of [
    [],
    ["unknown"],
    ["nightly", "extra"],
    ["nightly", "--target", "stable"],
    ["rollback-stable", "--build", "123"],
    ["promote", "--target", "latest"],
    ["promote", "--build", "../123"],
    ["promote", "--target", "invalid"],
    ["promote", "--target", "stable", "--soruce", "nightly"],
    ["promote", "--target", "stable", "extra"],
    ["promote", "--target", "stable", "--source"],
    ["promote", "--target", "stable", "--build", "../123"],
  ]) {
    for (const child of [command, ...command.commands])
      child.exitOverride().configureOutput({
        writeOut: () => undefined,
        writeErr: () => undefined,
      });
    await assert.rejects(command.parseAsync(rawArgs, { from: "user" }));
  }
  assert.equal(connections, 0);
});
