import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { buildIdSchema, macosArchitectures } from "../release/channels.ts";

// Preview has no public build identity, version allocation or updater.
export const previewVersion = "0.1.0";
const repository = "crystal-inc/crystal-releases";
const releases = `repos/${repository}/releases`;
const architecture = z.enum(macosArchitectures);
const installer = (arch: z.infer<typeof architecture>) =>
  `Crystal_Preview_${previewVersion}_darwin-${arch}.dmg`;

const draftIdentity = z.object({
  run: buildIdSchema,
  attempt: buildIdSchema,
  commit: z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .length(40),
});
type DraftIdentity = z.infer<typeof draftIdentity>;

function draftDetails(identity: DraftIdentity) {
  const { run, attempt, commit } = draftIdentity.parse(identity);
  return {
    tag_name: `preview-${run}-${attempt}`,
    name: `Crystal Preview · ${commit} · run ${run}.${attempt}`,
    draft: true,
    prerelease: true,
  };
}

function draftSchema(identity: DraftIdentity) {
  const details = draftDetails(identity);
  return z.object({
    id: z.number().int().safe().positive(),
    html_url: z.string().optional(),
    draft: z.literal(true),
    prerelease: z.literal(true),
    tag_name: z.literal(details.tag_name),
    name: z.literal(details.name),
    assets: z
      .array(
        z.object({
          name: z.union([
            z.literal(installer("aarch64")),
            z.literal(installer("x86_64")),
          ]),
          size: z.number().int().nonnegative(),
          digest: z.string().nullable(),
          state: z.string(),
        }),
      )
      .max(2),
  });
}

function headers(token: string) {
  if (!token) throw new Error("Missing draft token");
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
  };
}

export async function createPreviewDraft(
  identity: DraftIdentity,
  token: string,
  request: typeof fetch = fetch,
) {
  const response = await request(`https://api.github.com/${releases}`, {
    method: "POST",
    headers: { ...headers(token), "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify({
      ...draftDetails(identity),
      target_commitish: "main",
      make_latest: "false",
      body: "Internal Preview only. Do not publish. Download once both macOS jobs succeed. No automatic updates.",
    }),
  });
  if (!response.ok) throw new Error("Unable to create Preview draft");
  const draft = draftSchema(identity).parse(await response.json());
  if (draft.assets.length) throw new Error("Expected an empty Preview draft");
  // GitHub may use a temporary untagged URL while the release is a draft.
  const list = `https://github.com/${repository}/releases`;
  const url = draft.html_url;
  return {
    id: draft.id,
    link:
      url?.startsWith(`${list}/`) && /^[a-zA-Z0-9:/._-]+$/u.test(url)
        ? url
        : list,
  };
}

export async function uploadPreviewInstaller(
  input: DraftIdentity & { draftId: string; arch: string; directory: string },
  token: string,
  request: typeof fetch = fetch,
) {
  const arch = architecture.parse(input.arch);
  const schema = draftSchema(input);
  const id = buildIdSchema.parse(input.draftId);
  const name = installer(arch);
  const metadata = await readFile(
    join(input.directory, `build-${arch}.json`),
    "utf8",
  );
  z.object({
    variant: z.literal("preview"),
    identifier: z.literal("com.crystal.design.preview"),
    version: z.literal(previewVersion),
    architecture: z.literal(arch),
    commit: z.literal(input.commit),
    appSigning: z.literal("developer-id"),
    updaterSigning: z.literal("unsigned"),
  }).parse(JSON.parse(metadata));

  const bytes = await readFile(join(input.directory, name));
  if (!bytes.length) throw new Error("Empty Preview installer");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  // Use only the ID returned by this run's create call. Never look up or
  // replace a release by tag, follow a redirect, or accept an upload URL.
  const readDraft = async () => {
    const response = await request(`https://api.github.com/${releases}/${id}`, {
      headers: headers(token),
      redirect: "error",
    });
    if (!response.ok) throw new Error("Preview draft unavailable");
    const draft = schema.parse(await response.json());
    if (String(draft.id) !== id) throw new Error("Unexpected Preview draft");
    return draft.assets.find((asset) => asset.name === name);
  };
  let asset = await readDraft();
  if (!asset) {
    const response = await request(
      `https://uploads.github.com/${releases}/${id}/assets?name=${name}`,
      {
        method: "POST",
        headers: {
          ...headers(token),
          "Content-Type": "application/octet-stream",
        },
        redirect: "error",
        body: bytes,
      },
    );
    if (!response.ok) throw new Error("Preview upload failed");
    asset = await readDraft();
  }
  if (
    asset?.state !== "uploaded" ||
    asset.size !== bytes.length ||
    asset.digest !== digest
  )
    throw new Error("Preview draft does not contain the verified installer");
}
