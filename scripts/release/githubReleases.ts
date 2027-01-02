import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  buildRecordSchema,
  channelRecordSchema,
  buildIdSchema,
  verifyArtifacts,
  releaseAssets,
  createUpdateManifest,
  type ReleaseArtifacts,
  type BuildRecord,
  type ChannelRecord,
  channelSchema,
  type ReleaseChannel,
} from "./channels.ts";
import type { ReleaseRepository } from "./operations.ts";

const repository = "crystal-inc/crystal-releases";
const repositoryPath = `repos/${repository}`;
const releaseSchema = z.object({
  id: z.number().int().positive(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  tag_name: z.string(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int().nonnegative(),
      digest: z.string().nullable(),
    }),
  ),
});
const releaseTag = (channel: ReleaseChannel, buildId: string) =>
  `${channel}-${buildIdSchema.parse(buildId)}`;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** GitHub-specific transport; promotion rules do not depend on GitHub storage. */
interface GithubReleaseDependencies {
  readonly fetch?: typeof fetch;
  readonly gh?: (args: readonly string[]) => void | Promise<void>;
}

export class GithubReleaseRepository implements ReleaseRepository {
  constructor(
    private readonly token: string,
    private readonly dependencies: GithubReleaseDependencies = {},
  ) {}

  private async api(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<unknown | null> {
    const response = await (this.dependencies.fetch ?? fetch)(
      `https://api.github.com/${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (method === "GET" && response.status === 404) return null;
    if (!response.ok)
      throw new Error(
        `Release repository request failed (HTTP ${response.status})`,
      );
    return response.json();
  }

  private async release(tag: string): Promise<unknown | null> {
    // GraphQL finds drafts by tag; the REST tag endpoint only finds published releases.
    const result = z
      .object({
        data: z.object({
          repository: z.object({
            release: z
              .object({
                databaseId: z.number().int().positive(),
                tagName: z.literal(tag),
              })
              .nullable(),
          }),
        }),
      })
      .parse(
        await this.api("graphql", "POST", {
          query:
            'query Release($tag: String!) { repository(owner: "crystal-inc", name: "crystal-releases") { release(tagName: $tag) { databaseId tagName } } }',
          variables: { tag },
        }),
      );
    const release = result.data.repository.release;
    return release === null
      ? null
      : this.api(`${repositoryPath}/releases/${release.databaseId}`);
  }

  /**
   * Runs beside the event loop, never blocking it: GitHub closes an API
   * connection left idle for about 30 s, and a process blocked by a longer
   * transfer would send its next request over the closed connection.
   */
  private async gh(args: readonly string[]): Promise<void> {
    if (this.dependencies.gh) {
      await this.dependencies.gh(args);
      return;
    }
    const child = spawn("gh", args, {
      stdio: "inherit",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GH_TOKEN: this.token,
      },
      timeout: 120_000,
    });
    const [code, signal] = await once(child, "close");
    if (code !== 0)
      throw new Error(
        `gh ${args.slice(0, 2).join(" ")} failed (${signal ?? `exit ${code}`})`,
      );
  }

  async createdAt(run: string) {
    return z
      .object({ created_at: z.string() })
      .parse(
        await this.api(
          `${repositoryPath}/actions/runs/${buildIdSchema.parse(run)}`,
        ),
      ).created_at;
  }

  /** A single conditional ref update publishes both channel decisions and revocations. */
  async commit(head: string, message: string, files: Record<string, string>) {
    const input = {
      branch: { repositoryNameWithOwner: repository, branchName: "main" },
      expectedHeadOid: head,
      message: { headline: message },
      fileChanges: {
        additions: Object.entries(files).map(([path, contents]) => ({
          path,
          contents: Buffer.from(contents).toString("base64"),
        })),
      },
    };
    return z
      .object({
        data: z.object({
          createCommitOnBranch: z.object({
            commit: z.object({ oid: z.string() }),
          }),
        }),
      })
      .parse(
        await this.api("graphql", "POST", {
          query:
            "mutation Publish($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }",
          variables: { input },
        }),
      ).data.createCommitOnBranch.commit.oid;
  }

  async setLatest(build: BuildRecord | null, revision: number) {
    const tag = build
      ? releaseTag("stable", build.buildId)
      : `stable-paused-${revision}`;
    const current = await this.release(tag);
    if (!build && !current) {
      await this.api(`${repositoryPath}/releases`, "POST", {
        tag_name: tag,
        target_commitish: "main",
        name: "Crystal downloads paused",
        body: "Installers are temporarily unavailable. Please check back for the next verified release.",
        make_latest: "true",
      });
    } else {
      const selected = releaseSchema.parse(current);
      if (
        selected.draft ||
        selected.prerelease ||
        selected.tag_name !== tag ||
        (!build && selected.assets.length)
      )
        throw new Error("Cannot select unverified GitHub Latest");
      if (build) this.requireAssets(build, selected);
      const latest = await this.api(`${repositoryPath}/releases/latest`);
      if (!latest || releaseSchema.parse(latest).tag_name !== tag)
        await this.api(`${repositoryPath}/releases/${selected.id}`, "PATCH", {
          make_latest: "true",
        });
    }
    const result = releaseSchema.parse(
      await this.api(`${repositoryPath}/releases/latest`),
    );
    if (
      result.tag_name !== tag ||
      result.prerelease ||
      result.draft ||
      (!build && result.assets.length)
    )
      throw new Error("Unexpected GitHub Latest");
    if (build) this.requireAssets(build, result);
  }

  private requireAssets(
    build: BuildRecord,
    release: z.infer<typeof releaseSchema>,
  ) {
    const manifest = Buffer.from(
      json(
        createUpdateManifest(build, {
          kind: "static-http",
          baseUrl: `https://github.com/${repository}/releases/download/${release.tag_name}`,
        }),
      ),
    );
    const approved = [
      ...releaseAssets(build),
      {
        name: "latest.json",
        size: manifest.length,
        sha256: createHash("sha256").update(manifest).digest("hex"),
      },
    ];
    if (
      release.assets.some(
        (file) =>
          file.name.endsWith(".dmg") &&
          !approved.some((asset) => asset.name === file.name),
      )
    )
      throw new Error("Unapproved installer in release");
    for (const asset of approved) {
      if (
        !release.assets.some(
          (file) =>
            file.name === asset.name &&
            file.size === asset.size &&
            file.digest === `sha256:${asset.sha256}`,
        )
      )
        throw new Error("Release no longer contains the approved assets");
    }
  }

  async verifyTarget(name: ReleaseChannel, build: BuildRecord) {
    const tag = releaseTag(name, build.buildId);
    const release = releaseSchema.parse(await this.release(tag));
    if (
      release.tag_name !== tag ||
      release.draft ||
      release.prerelease !== (name === "nightly")
    )
      throw new Error("Unexpected release flags");
    this.requireAssets(build, release);
  }

  async read(channel: ReleaseChannel, buildId: string) {
    const tag = releaseTag(channel, buildId);
    const release = releaseSchema.parse(await this.release(tag));
    if (
      release.draft ||
      release.tag_name !== tag ||
      release.prerelease !== (channel !== "stable")
    )
      throw new Error(
        "Selected channel release is not published or has unexpected flags",
      );
    const directory = await mkdtemp(join(tmpdir(), "crystal-promotion-"));
    try {
      await this.gh([
        "release",
        "download",
        tag,
        "--repo",
        repository,
        "--dir",
        directory,
        "--pattern",
        "build.json",
        "--pattern",
        "channel.json",
      ]);
      const build = buildRecordSchema.parse(
        JSON.parse(await readFile(join(directory, "build.json"), "utf8")),
      );
      const record = channelRecordSchema.parse(
        JSON.parse(await readFile(join(directory, "channel.json"), "utf8")),
      );
      if (
        build.buildId !== buildId ||
        record.buildId !== buildId ||
        record.channel !== channel
      )
        throw new Error(
          "Release metadata does not match the selected channel and build",
        );
      this.requireAssets(build, release);
      const assets = releaseAssets(build);
      await this.gh([
        "release",
        "download",
        tag,
        "--repo",
        repository,
        "--dir",
        directory,
        ...assets.flatMap((asset) => ["--pattern", asset.name]),
      ]);
      const artifacts = Object.fromEntries(
        await Promise.all(
          assets.map(
            async (asset) =>
              [
                asset.name,
                await readFile(join(directory, asset.name)),
              ] as const,
          ),
        ),
      );
      verifyArtifacts(build, artifacts);
      return { build, channel: record, artifacts };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async publish(
    build: BuildRecord,
    channel: ChannelRecord,
    artifacts: ReleaseArtifacts,
  ): Promise<void> {
    verifyArtifacts(build, artifacts);
    const name = channelSchema.parse(channel.channel);
    const tag = releaseTag(name, build.buildId);
    const existing = await this.release(tag);
    if (existing !== null && !releaseSchema.parse(existing).draft) {
      const published = await this.read(name, build.buildId);
      if (
        json(published.build) !== json(build) ||
        published.channel.sourceChannel !== channel.sourceChannel
      )
        throw new Error(
          "A published release cannot be replaced with different artifacts or provenance",
        );
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "crystal-publication-"));
    try {
      const assets = releaseAssets(build);
      const files = [
        "build.json",
        "channel.json",
        "SHA256SUMS",
        "latest.json",
        ...assets.map((asset) => asset.name),
      ];
      for (const asset of assets)
        await writeFile(join(directory, asset.name), artifacts[asset.name]!);
      await writeFile(join(directory, "build.json"), json(build));
      await writeFile(join(directory, "channel.json"), json(channel));
      await writeFile(
        join(directory, "SHA256SUMS"),
        assets.map((asset) => `${asset.sha256}  ${asset.name}\n`).join(""),
      );
      await writeFile(
        join(directory, "latest.json"),
        json(this.manifest(build, channel)),
      );
      if (existing === null) {
        await this.gh([
          "release",
          "create",
          tag,
          "--repo",
          repository,
          "--target",
          "main",
          "--draft",
          "--latest=false",
          "--title",
          `Crystal ${build.version} · ${channel.channel}`,
          "--notes",
          `Build ${build.buildId}. Channel: ${channel.channel}. Promoted from: ${channel.sourceChannel ?? "main"}.\n\nDeveloper ID signed macOS installers, notarized by Apple. Updater archives are cryptographically signed.`,
        ]);
      }
      const pending = releaseSchema.parse(await this.release(tag));
      if (!pending.draft || pending.tag_name !== tag)
        throw new Error("Expected an unpublished draft");
      const missing: string[] = [];
      for (const name of files) {
        const asset = pending.assets.find(
          (candidate) => candidate.name === name,
        );
        if (!asset) missing.push(join(directory, name));
        else {
          const bytes = await readFile(join(directory, name));
          z.object({
            size: z.literal(bytes.length),
            digest: z.literal(
              `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
            ),
          }).parse(asset);
        }
      }
      // Resume interrupted uploads without replacing any asset, even in a draft.
      if (missing.length)
        await this.gh([
          "release",
          "upload",
          tag,
          "--repo",
          repository,
          ...missing,
        ]);
      const draft = releaseSchema.parse(await this.release(tag));
      if (
        !draft.draft ||
        json(draft.assets.map((asset) => asset.name).sort()) !==
          json([...files].sort())
      )
        throw new Error(
          "Draft does not contain exactly the verified public artifact allowlist",
        );
      for (const name of files) {
        const bytes = await readFile(join(directory, name));
        z.object({
          name: z.literal(name),
          size: z.literal(bytes.length),
          digest: z.literal(
            `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          ),
        }).parse(draft.assets.find((asset) => asset.name === name));
      }
      await this.api(`${repositoryPath}/releases/${draft.id}`, "PATCH", {
        draft: false,
        prerelease: channel.channel !== "stable",
        make_latest: "false",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private manifest(build: BuildRecord, channel: ChannelRecord) {
    return createUpdateManifest(build, {
      kind: "static-http",
      baseUrl: `https://github.com/${repository}/releases/download/${releaseTag(channelSchema.parse(channel.channel), build.buildId)}`,
    });
  }
}
