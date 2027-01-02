import { appendFile, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import {
  buildIdSchema,
  buildRecordSchema,
  type BuildRecord,
  type ReleaseChannel,
} from "./channels.ts";
import { GithubReleaseRepository } from "./githubReleases.ts";
import { preparePromotion, prepareNightly } from "./operations.ts";
import {
  channels,
  lookup,
  matchesReservation,
  planChange,
  policySchema,
  stateSchema,
  type State,
} from "./state.ts";
import { channelFiles, decisionSigner, json } from "./decisions.ts";
import { reconcile } from "./distribution.ts";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing release configuration: ${name}`);
  return value;
}
const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const recordPath = (id: string) =>
  `channels/builds/${buildIdSchema.parse(id)}.json`;
const git = (...args: string[]) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
const report = async (message: string) =>
  appendFile(env("GITHUB_STEP_SUMMARY"), message + "\n");
type Operation =
  "nightly" | "promote" | "rollback-stable" | "rollback-nightly" | "renew";

async function execute(operation: Operation, requestedId?: string) {
  if (env("GITHUB_REF") !== "refs/heads/main")
    throw new Error("Main branch required");
  const actor = env("GITHUB_ACTOR");
  const run = buildIdSchema.parse(env("GITHUB_RUN_ID"));
  const repository = new GithubReleaseRepository(env("GH_TOKEN"));
  const statePath = "channels/state.json";
  const current = stateSchema.parse(await read(statePath));
  const policy = policySchema.parse(await read("channels/policy.json"));
  const files: Record<string, string> = {};
  const builds = new Map<ReleaseChannel, BuildRecord | null>();
  let state: State = current;
  let changed = channels.filter((name) => current[name].lastRun === run);
  await report(`## ${operation} · ${actor} · run ${run}`);
  if (changed.length) {
    // A previous attempt moved the ref but didn't finish every external check.
    for (const name of changed) {
      const id = state[name].target;
      builds.set(
        name,
        id ? buildRecordSchema.parse(await read(recordPath(id))) : null,
      );
      for (const suffix of [".json", "-v2.json"]) {
        const path = `channels/${name}${suffix}`;
        files[path] = await readFile(path, "utf8");
      }
    }
  } else {
    const dispatched =
      operation === "nightly" || operation === "renew"
        ? current
        : stateSchema.parse(
            JSON.parse(git("show", `${env("GITHUB_SHA")}:${statePath}`)),
          );
    const publicKey = env("CRYSTAL_RELEASE_DECISION_PUBLIC_KEY");
    const signer = decisionSigner(
      env("CRYSTAL_RELEASE_DECISION_PRIVATE_KEY"),
      publicKey,
    );
    let publication: Awaited<ReturnType<typeof preparePromotion>> | undefined;
    if (operation === "nightly") {
      publication = await prepareNightly({
        buildId: run,
        nightlyNumber: Number(env("CRYSTAL_RELEASE_NIGHTLY_NUMBER")),
        buildNumber: Number(env("CRYSTAL_RELEASE_BUILD_NUMBER")),
        buildDate: env("CRYSTAL_RELEASE_BUILD_DATE"),
        decisionPublicKey: publicKey,
        version: env("CRYSTAL_RELEASE_VERSION"),
        sourceCommit: env("CRYSTAL_SOURCE_SHA"),
        actor,
        directory: env("CRYSTAL_ARTIFACTS_DIRECTORY"),
      });
      files[recordPath(run)] = json(publication.build);
    } else if (operation === "promote") {
      const id = requestedId ?? dispatched.nightly.target;
      if (!id || !dispatched.nightly.history.includes(id))
        throw new Error("No eligible Nightly at dispatch");
      publication = await preparePromotion(id, actor, repository);
      if (!isDeepStrictEqual(publication.build, await read(recordPath(id))))
        throw new Error("Nightly changed after publication");
    }
    ({ state, changed } = planChange(
      current,
      policy,
      publication
        ? {
            kind: "publish",
            channel: operation === "nightly" ? "nightly" : "stable",
            build: publication.build,
          }
        : operation === "renew"
          ? { kind: "renew" }
          : {
              kind: "rollback",
              channel: operation === "rollback-stable" ? "stable" : "nightly",
            },
      run,
      dispatched,
    ));
    if (!changed.length) return report("No v2 channel to refresh yet.");
    const issuedAt = Math.floor(Date.now() / 1000);
    for (const name of changed) {
      const track = state[name];
      let build: BuildRecord | null = publication?.build ?? null;
      if (track.target && !publication) {
        try {
          build = buildRecordSchema.parse(await read(recordPath(track.target)));
          if (
            build.decisionPublicKey !== publicKey ||
            !matchesReservation(lookup(state, track.target), build)
          )
            throw new Error("Untrusted target");
          await repository.verifyTarget(name, build);
        } catch (error) {
          if (operation === "renew") throw error;
          await report(
            `- ${name} fallback could not be verified. Pausing offers.`,
          );
          track.target = null;
          track.pausedAt = track.revision;
          delete track.fallback;
          build = null;
        }
      }
      builds.set(name, build);
      Object.assign(
        files,
        channelFiles(state, policy, name, build, signer, issuedAt),
      );
    }
    if (publication)
      await repository.publish(
        publication.build,
        publication.channel,
        publication.artifacts,
      );
    files[statePath] = json(state);
    const sha = await repository.commit(
      git("rev-parse", "HEAD"),
      `${operation} by ${actor} (run ${run})`,
      files,
    );
    await report(`Published channel state at \`${sha}\`.`);
  }
  const results = await Promise.all(
    changed.map((name) =>
      reconcile({
        name,
        state,
        files,
        build: builds.get(name)!,
        repository,
        report,
        notify: {
          url: env("CRYSTAL_RELEASE_NOTIFY_URL"),
          oidcUrl: env("ACTIONS_ID_TOKEN_REQUEST_URL"),
          oidcToken: env("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
        },
      }),
    ),
  );
  await report("Checks cover public offers. Offline device state is unknown.");
  if (results.includes(false))
    throw new Error(
      "Incomplete distribution. Re-run this workflow to reconcile.",
    );
  if (changed.some((name) => !state[name].target))
    throw new Error("Offers paused. A verified corrective build is required.");
}

export function createReleaseCommand(run: typeof execute = execute) {
  const command = new Command("crystal-channels");
  for (const name of [
    "nightly",
    "rollback-stable",
    "rollback-nightly",
    "renew",
  ] as const)
    command.command(name).action(() => run(name));
  command
    .command("promote")
    .option(
      "--build <id>",
      "Verified nightly run, defaults to Nightly at dispatch",
    )
    .action(({ build }: { build?: string }) =>
      run("promote", buildIdSchema.optional().parse(build || undefined)),
    );
  return command;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await createReleaseCommand()
    .parseAsync()
    .catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : "Release operation failed",
      );
      process.exitCode = 1;
    });
}
