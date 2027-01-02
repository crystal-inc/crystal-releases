import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  notificationFailureMessage,
  notifyStableRelease,
} from "./release-notify.ts";
import { installAppleProvisioningProfile } from "./apple-provisioning-profile.ts";
import { execFileSync } from "node:child_process";
import { allocate, stateSchema } from "../release/state.ts";
import { GithubReleaseRepository } from "../release/githubReleases.ts";
import { json } from "../release/decisions.ts";
import { identitySchema } from "../release/channels.ts";
import { versionBumpSchema, type VersionBump } from "../release/versions.ts";
import {
  createPreviewDraft,
  previewVersion,
  uploadPreviewInstaller,
} from "./preview.ts";
import { versionSchema, signatureSchema } from "../release/channels.ts";

const commitSchema = z
  .string()
  .length(40)
  .regex(/^[a-f0-9]{40}$/u);
const sourceRefSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/u)
  .refine(
    (value) =>
      value.trim() === value && !value.includes("..") && !value.includes("//"),
  );

const previewBranch = sourceRefSchema
  .transform((ref) => ref.replace(/^refs\/heads\//u, ""))
  .pipe(sourceRefSchema)
  .refine(
    (branch) =>
      !branch.startsWith("refs/") && !commitSchema.safeParse(branch).success,
  );
const previewKind = z.enum(["preview", "test"]);

type BuildRequest = Readonly<{ sourceRef: string }> &
  (
    | Readonly<{ kind: "preview"; expectedCommit?: string }>
    | Readonly<{ kind: "nightly"; bump: VersionBump }>
  );

const dispatchSourceSchema = z.object({
  source_repository: z.literal("crystal-inc/crystal"),
  source_sha: commitSchema,
});

export function parseBuildRequest(
  eventName: string,
  event: unknown,
  appSlug?: string,
): BuildRequest {
  switch (eventName) {
    case "workflow_dispatch": {
      const result = z
        .object({
          inputs: z.union([
            z.object({
              source_ref: previewBranch.default("main"),
              build_kind: previewKind.default("preview"),
            }),
            z.object({
              source_ref: sourceRefSchema,
              build_kind: z.literal("nightly"),
              bump: versionBumpSchema.default("patch"),
            }),
          ]),
        })
        .safeParse(event);
      if (!result.success) throw new Error("Invalid manual build request");
      const inputs = result.data.inputs;
      return inputs.build_kind === "nightly"
        ? { sourceRef: inputs.source_ref, kind: "nightly", bump: inputs.bump }
        : {
            sourceRef: inputs.source_ref,
            kind: "preview",
          };
    }
    case "repository_dispatch": {
      if (!appSlug) throw new Error("Release App is missing");
      const result = z
        .object({
          action: z.literal("crystal-native-build"),
          sender: z.object({
            type: z.literal("Bot"),
            login: z.literal(`${appSlug}[bot]`),
          }),
          client_payload: z.discriminatedUnion("build_kind", [
            dispatchSourceSchema.extend({
              build_kind: z.literal("nightly"),
              bump: versionBumpSchema.default("patch"),
            }),
            dispatchSourceSchema.extend({
              build_kind: previewKind,
            }),
          ]),
        })
        .safeParse(event);
      if (!result.success)
        throw new Error(
          "Build dispatch is not a valid request from the configured release App",
        );
      const payload = result.data.client_payload;
      const sourceRef = payload.source_sha;
      return payload.build_kind === "nightly"
        ? { sourceRef, kind: "nightly", bump: payload.bump }
        : { sourceRef: "main", kind: "preview", expectedCommit: sourceRef };
    }
    default:
      throw new Error("Unsupported build event");
  }
}

type RequestFetch = (
  url: string,
  options: {
    headers: Record<string, string>;
    signal: AbortSignal;
    method?: string;
    body?: string;
  },
) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>;

export async function resolveBuildRequest(
  request: BuildRequest,
  token: string,
  requestFetch: RequestFetch = fetch,
) {
  if (!token) throw new Error("Source token is missing");
  const get = async (path: string): Promise<unknown> => {
    const response = await requestFetch(
      `https://api.github.com/repos/${path}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok)
      throw new Error(`Private source access failed (HTTP ${response.status})`);
    try {
      return await response.json();
    } catch {
      throw new Error(`Private source API response is invalid`);
    }
  };
  let commit: string;
  if (request.kind === "preview") {
    const branch = previewBranch.parse(request.sourceRef);
    const head = z
      .object({
        name: z.literal(branch),
        protected: z.boolean(),
        commit: z.object({ sha: commitSchema }),
      })
      .parse(
        await get(`crystal-inc/crystal/branches/${encodeURIComponent(branch)}`),
      );
    if (branch !== "main" && !head.protected)
      throw new Error("Preview requires a protected source branch");
    commit = head.commit.sha;
    if (request.expectedCommit && commit !== request.expectedCommit)
      throw new Error("Preview dispatch does not match main");
  } else {
    const source = z
      .object({ sha: commitSchema })
      .safeParse(
        await get(
          `crystal-inc/crystal/commits/${encodeURIComponent(request.sourceRef)}`,
        ),
      );
    if (!source.success)
      throw new Error("Source did not resolve to a complete commit SHA");
    commit = source.data.sha;
  }
  const helper = z
    .object({
      sha: commitSchema,
      submodule_git_url: z.enum([
        "git@github.com:crystal-inc/crystal-server.git",
        "https://github.com/crystal-inc/crystal-server.git",
      ]),
    })
    .safeParse(
      await get(
        `crystal-inc/crystal/contents/.private/crystal-server?ref=${commit}`,
      ),
    );
  if (!helper.success)
    throw new Error("Source has an unexpected helper submodule");
  const helperCommit = z
    .object({ sha: z.literal(helper.data.sha) })
    .safeParse(
      await get(`crystal-inc/crystal-server/commits/${helper.data.sha}`),
    );
  if (!helperCommit.success)
    throw new Error("Pinned helper commit is unavailable");
  return {
    commit,
    kind: request.kind,
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing CI configuration: ${name}`);
  return value;
}

async function prepareBuildRequest(): Promise<void> {
  const event: unknown = JSON.parse(
    await readFile(requiredEnv("GITHUB_EVENT_PATH"), "utf8"),
  );
  const request = parseBuildRequest(
    requiredEnv("GITHUB_EVENT_NAME"),
    event,
    process.env.RELEASE_APP_SLUG,
  );
  const run = requiredEnv("GITHUB_RUN_ID");
  const state =
    request.kind === "nightly"
      ? stateSchema.parse(
          JSON.parse(await readFile("channels/state.json", "utf8")),
        )
      : undefined;
  const existing = state?.allocations.find((entry) => entry.buildId === run);
  const build = await resolveBuildRequest(
    existing ? { ...request, sourceRef: existing.sourceCommit } : request,
    requiredEnv("SOURCE_READ_TOKEN"),
  );
  const output = requiredEnv("GITHUB_OUTPUT");
  await appendFile(output, `commit=${build.commit}\nkind=${request.kind}\n`);
  if (request.kind === "nightly" && state) {
    const repo = new GithubReleaseRepository(requiredEnv("CHANNEL_TOKEN"));
    const allocation = allocate(state, {
      buildId: run,
      sourceCommit: build.commit,
      bump: request.bump,
      createdAt: await repo.createdAt(run),
      decisionPublicKey: requiredEnv("CRYSTAL_RELEASE_DECISION_PUBLIC_KEY"),
    });
    if (!existing)
      await repo.commit(
        execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        `Reserve Nightly ${allocation.buildNumber} for run ${run}`,
        { "channels/state.json": json(state) },
      );
    const { version, buildDate, buildNumber, nightlyNumber } = allocation;
    await appendFile(
      output,
      `version=${version}\nnightly_number=${nightlyNumber}\nbuild_number=${buildNumber}\nbuild_date=${buildDate}\n`,
    );
    await appendFile(
      requiredEnv("GITHUB_STEP_SUMMARY"),
      `Nightly **${version}-nightly.${buildDate}.${nightlyNumber}** (run ${run}).\n`,
    );
  } else {
    const attempt = requiredEnv("GITHUB_RUN_ATTEMPT");
    const { id, link } = await createPreviewDraft(
      { run, attempt, commit: build.commit },
      requiredEnv("CHANNEL_TOKEN"),
    );
    const review = request.sourceRef !== "main";
    await appendFile(
      output,
      `version=${previewVersion}\npreview_id=${id}\npreview_attempt=${attempt}\nreview=${review}\n`,
    );
    await appendFile(
      requiredEnv("GITHUB_STEP_SUMMARY"),
      `Crystal Preview from crystal-inc/crystal at \`${build.commit}\`. [Open draft preview-${run}-${attempt}](${link}). Wait for both Mac builds, then download \`aarch64\` for Apple Silicon or \`x86_64\` for Intel.\n` +
        (review
          ? "Review this exact commit before approving release-preview. Paste the full commit SHA as the approval comment.\n"
          : ""),
    );
  }
  console.log("Source commit and pinned helper access verified.");
}

// Fail closed: only integrity-only public registry resolutions enter the cache.
// Fetch happens away from private source; file/Git/URL packages and patches are excluded.
export function canCachePublicPnpmPackages(lockfile: string): boolean {
  const packages = lockfile
    .split(/^packages:\s*$/m)[1]
    ?.split(/^snapshots:\s*$/m)[0];
  if (!packages || /^patchedDependencies:/m.test(lockfile)) return false;
  const entries = packages.match(/^  \S.*:\s*$/gm) ?? [];
  const resolutions = packages.match(/^    resolution:.*$/gm) ?? [];
  return (
    resolutions.length > 0 &&
    resolutions.length === entries.length &&
    resolutions.every((line) =>
      /^    resolution: \{integrity: sha(?:512|256|1)-[A-Za-z0-9+/=]+\}$/.test(
        line,
      ),
    ) &&
    entries.every((line) => !/(?:file:|link:|git\+|https?:\/\/)/.test(line))
  );
}

export function dependencyFingerprint(
  files: readonly (readonly [string, string | Buffer])[],
): string {
  const hash = createHash("sha256");
  for (const [name, content] of files)
    hash.update(name).update("\0").update(content).update("\0");
  return hash.digest("hex");
}

async function prepareCacheInputs(): Promise<void> {
  const source = join(requiredEnv("RUNNER_TEMP"), "crystal-source");
  const pnpm = await readFile(join(source, "pnpm-lock.yaml"), "utf8");
  const cargoFiles = await Promise.all(
    [
      "apps/native/src-tauri/Cargo.lock",
      "packages/render-core/Cargo.lock",
      "packages/plugins/plugin-runtime-native/Cargo.lock",
    ].map(async (name): Promise<[string, Buffer]> => [
      name,
      await readFile(join(source, name)),
    ]),
  );
  await appendFile(
    requiredEnv("GITHUB_OUTPUT"),
    [
      `pnpm_key=${dependencyFingerprint([["pnpm-lock.yaml", pnpm]])}`,
      `pnpm_public=${canCachePublicPnpmPackages(pnpm)}`,
      `cargo_key=${dependencyFingerprint(cargoFiles)}`,
      "",
    ].join("\n"),
  );
  console.log(
    "Dependency fingerprints prepared; only registry packages are eligible for public caching.",
  );
}

async function prepareArtifacts(): Promise<void> {
  if (requiredEnv("CRYSTAL_BUILD_KIND") !== "nightly")
    throw new Error("Only Nightly artifacts may be staged for public upload");
  const result = z
    .object({
      CRYSTAL_RELEASE_VERSION: versionSchema,
      CRYSTAL_SOURCE_SHA: commitSchema,
      CRYSTAL_BUILD_ARCH: z.enum(["aarch64", "x86_64"]),
      RUNNER_TEMP: z.string().min(1),
    })
    .safeParse(process.env);
  if (!result.success) throw new Error("Artifact configuration is invalid");
  const {
    CRYSTAL_RELEASE_VERSION: version,
    CRYSTAL_SOURCE_SHA: commit,
    CRYSTAL_BUILD_ARCH: arch,
    RUNNER_TEMP: temporary,
  } = result.data;
  const source = join(temporary, "crystal-release");
  const destination = join(temporary, "crystal-public-artifacts");
  const metadata: unknown = JSON.parse(
    await readFile(join(source, `build-${arch}.json`), "utf8"),
  );
  const build = z
    .object({
      version: z.literal(version),
      architecture: z.literal(arch),
      commit: z.literal(commit),
      appSigning: z.literal("developer-id"),
      updaterSigning: z.literal("signed"),
    })
    .safeParse(metadata);
  if (!build.success)
    throw new Error("Artifact metadata does not match the requested build");
  const identity = identitySchema.parse(metadata);
  if (
    identity.buildId !== requiredEnv("GITHUB_RUN_ID") ||
    identity.buildId !== requiredEnv("CRYSTAL_RELEASE_BUILD_ID") ||
    String(identity.nightlyNumber) !==
      requiredEnv("CRYSTAL_RELEASE_NIGHTLY_NUMBER") ||
    String(identity.buildNumber) !==
      requiredEnv("CRYSTAL_RELEASE_BUILD_NUMBER") ||
    identity.buildDate !== requiredEnv("CRYSTAL_RELEASE_BUILD_DATE") ||
    identity.decisionPublicKey !==
      requiredEnv("CRYSTAL_RELEASE_DECISION_PUBLIC_KEY")
  )
    throw new Error("Packaged updater differs from reserved identity");
  const stem = `Crystal_${version}_darwin-${arch}`;
  const readArtifact = async (name: string) => ({
    name,
    bytes: await readFile(join(source, name)),
  });
  const [installer, updater, signatureFile] = await Promise.all([
    readArtifact(`${stem}.dmg`),
    readArtifact(`${stem}.app.tar.gz`),
    readArtifact(`${stem}.app.tar.gz.sig`),
  ]);
  const files = [installer, updater, signatureFile];
  if (files.some((file) => !file.bytes.length))
    throw new Error("Release artifact is empty");
  const signature = signatureSchema.parse(
    signatureFile.bytes.toString("utf8").trim(),
  );
  signatureFile.bytes = Buffer.from(`${signature}\n`);
  // Never carry over files from a previous invocation into the upload directory.
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  for (const file of files)
    await writeFile(join(destination, file.name), file.bytes);
  await writeFile(
    join(destination, "SHA256SUMS"),
    files
      .map(
        (file) =>
          `${createHash("sha256").update(file.bytes).digest("hex")}  ${file.name}\n`,
      )
      .join(""),
  );
  console.log(
    "Installer, authenticated updater and checksum allowlist prepared.",
  );
}

async function prepareReleaseNotification(): Promise<void> {
  const bytes = await readFile("channels/stable.json");
  const revision = createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  await notifyStableRelease({
    url: process.env.CRYSTAL_RELEASE_NOTIFY_URL ?? "",
    oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "",
    oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "",
    revision,
  });
  console.log(
    "Stable publication acknowledged; connected apps can check the signed update.",
  );
}

export async function runCiCli(args: readonly string[]): Promise<void> {
  if (args.length !== 1)
    throw new Error(
      "Expected one CI command: request, cache, apple-profile, artifacts, upload-preview or notify-release",
    );
  switch (args[0]) {
    case "request":
      return prepareBuildRequest();
    case "cache":
      return prepareCacheInputs();
    case "notify-release":
      return prepareReleaseNotification();
    case "artifacts":
      return prepareArtifacts();
    case "upload-preview":
      if (
        requiredEnv("CRYSTAL_BUILD_KIND") !== "preview" ||
        requiredEnv("CRYSTAL_RELEASE_VERSION") !== previewVersion
      )
        throw new Error("Expected a Preview build");
      return uploadPreviewInstaller(
        {
          run: requiredEnv("GITHUB_RUN_ID"),
          attempt: requiredEnv("PREVIEW_ATTEMPT"),
          draftId: requiredEnv("PREVIEW_ID"),
          commit: requiredEnv("CRYSTAL_SOURCE_SHA"),
          arch: requiredEnv("CRYSTAL_BUILD_ARCH"),
          directory: join(requiredEnv("RUNNER_TEMP"), "crystal-release"),
        },
        requiredEnv("PREVIEW_TOKEN"),
      );
    case "apple-profile":
      return installAppleProvisioningProfile({
        encodedProfile: requiredEnv("APPLE_PROVISIONING_PROFILE_BASE64"),
        directory: requiredEnv("RUNNER_TEMP"),
        githubEnv: requiredEnv("GITHUB_ENV"),
      });
    default:
      throw new Error("Unknown CI command");
  }
}

export function ciFailureMessage(error: unknown): string {
  return (
    notificationFailureMessage(error) ??
    "CI preparation failed; verify the command, configuration and source access."
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCiCli(process.argv.slice(2)).catch((error: unknown) => {
    // Neither response bodies nor unexpected errors from private source reach public logs.
    console.error(ciFailureMessage(error));
    process.exitCode = 1;
  });
}
