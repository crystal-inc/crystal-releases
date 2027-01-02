import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { z } from "zod";
import {
  createUpdateManifest,
  publicKeySchema,
  type BuildRecord,
  type ReleaseChannel,
} from "./channels.ts";
import {
  authorizedSources,
  lookup,
  matchesReservation,
  type State,
  type policySchema,
} from "./state.ts";
import { compareVersions } from "./versions.ts";

export const json = (object: unknown) => JSON.stringify(object, null, 2) + "\n";
export function decisionSigner(pem: string, publicKey: string) {
  const key = createPrivateKey(pem);
  const bytes = createPublicKey(key).export({ format: "jwk" });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !bytes.x ||
    Buffer.from(bytes.x, "base64url").toString("base64") !==
      publicKeySchema.parse(publicKey)
  )
    throw new Error("Decision key pair does not match");
  return {
    publicKey,
    sign: (payload: Buffer) => sign(null, payload, key).toString("base64"),
  };
}

export function channelFiles(
  state: State,
  policy: z.infer<typeof policySchema>,
  channel: ReleaseChannel,
  build: BuildRecord | null,
  signer: ReturnType<typeof decisionSigner>,
  issuedAt: number,
) {
  const { revision, target: id } = state[channel];
  if (!revision || (build?.buildId ?? null) !== id)
    throw new Error("Decision target mismatch");
  if (build) {
    if (
      build.decisionPublicKey !== signer.publicKey ||
      !matchesReservation(lookup(state, build.buildId), build) ||
      state.blockedBuilds.includes(build.buildId) ||
      compareVersions(build.version, policy.minimumVersion) < 0
    )
      throw new Error("Unsafe decision target");
  }
  const releaseTag = `${channel}-${id}`;
  const manifest = build
    ? createUpdateManifest(build, {
        kind: "static-http",
        baseUrl: `https://github.com/crystal-inc/crystal-releases/releases/download/${releaseTag}`,
      })
    : null;
  const legacy = manifest
    ? { ...manifest, channel, buildId: id, releaseTag }
    : { schemaVersion: 1, channel, stopped: true };
  const target =
    build && manifest
      ? {
          buildId: build.buildId,
          buildNumber: build.buildNumber,
          nightlyNumber: build.nightlyNumber,
          buildDate: build.buildDate,
          version: build.version,
          platforms: manifest.platforms,
        }
      : null;
  const payload = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      channel,
      revision,
      issuedAt,
      expiresAt: issuedAt + 7 * 86400,
      target,
      rollbackFrom: authorizedSources(state, policy, channel, "rollback"),
      switchFrom: authorizedSources(state, policy, channel, "switch"),
      blockedBuilds: state.blockedBuilds,
      minimumVersion: policy.minimumVersion,
    }),
  );
  const signed = {
    ...(manifest && {
      version: manifest.version,
      installationPolicy: manifest.installationPolicy,
      platforms: manifest.platforms,
    }),
    decision: payload.toString("base64"),
    decisionSignature: signer.sign(payload),
  };
  return {
    [`channels/${channel}.json`]: json(legacy),
    [`channels/${channel}-v2.json`]: json(signed),
  };
}
