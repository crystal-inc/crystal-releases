import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout } from "node:timers/promises";
import {
  notifyStableRelease,
  notificationFailureMessage,
} from "../ci/release-notify.ts";
import {
  macosArchitectures,
  type BuildRecord,
  type ReleaseChannel,
} from "./channels.ts";
import type { State } from "./state.ts";
import type { GithubReleaseRepository } from "./githubReleases.ts";

export function checkDownloadPage(html: string, build: BuildRecord | null) {
  const links = new Set(
    html.match(
      /https:\/\/github\.com\/crystal-inc\/crystal-releases\/releases\/download\/[^"'<>\s]+?\.dmg/gu,
    ) ?? [],
  );
  const expected = new Set(
    build
      ? macosArchitectures.map(
          (arch) =>
            `https://github.com/crystal-inc/crystal-releases/releases/download/stable-${build.buildId}/${build.installers[arch].name}`,
        )
      : [],
  );
  if (
    !isDeepStrictEqual(links, expected) ||
    (!build &&
      !html.includes("The Mac installers are temporarily unavailable."))
  )
    throw new Error("Unconfirmed public installer links");
}

export async function reconcile(
  input: {
    name: ReleaseChannel;
    state: State;
    build: BuildRecord | null;
    files: Record<string, string>;
    repository: Pick<GithubReleaseRepository, "setLatest">;
    notify: { url: string; oidcUrl: string; oidcToken: string };
    report: (message: string) => Promise<void>;
  },
  request: typeof fetch = fetch,
  wait: () => Promise<void> = () => setTimeout(10_000),
) {
  const { name, state, build, files, report, repository, notify } = input;
  const { revision, previous, target } = state[name];
  await report(
    `### ${name} · revision ${revision} · ${previous ?? "none"} → ${target ?? "paused, corrective release required"}\n`,
  );
  let failed = false;
  async function check(label: string, operation: () => Promise<void>) {
    try {
      await operation();
      await report(`- **OK** ${name} · ${label}`);
    } catch (error) {
      failed = true;
      await report(
        `- **FAILED** ${name} · ${label} ${notificationFailureMessage(error) ?? ""}`,
      );
    }
  }
  const pointer = files[`channels/${name}.json`]!;
  const decision = files[`channels/${name}-v2.json`]!;
  const raw = `https://raw.githubusercontent.com/crystal-inc/crystal-releases/main/channels/${name}`;
  // A fresh raw.githubusercontent.com edge may still have the previous ref for five minutes.
  async function probe(
    url: string,
    validate: (response: Response) => Promise<boolean>,
  ) {
    for (let i = 0; i < 34; i++) {
      try {
        const response = await request(url, {
          headers: {
            "Cache-Control": "no-cache",
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) CrystalReleaseCheck",
          },
          signal: AbortSignal.timeout(15000),
        });
        if (response.ok && (await validate(response))) return;
      } catch {
        /* compare the next public response until the cache has had time to expire */
      }
      if (i < 33) await wait();
    }
    throw new Error("Public distribution did not converge");
  }
  const matches = (url: string, expected: string) =>
    probe(url, async (response) =>
      isDeepStrictEqual(await response.json(), JSON.parse(expected)),
    );
  await check("v2 refresh and SSE acknowledgement", () =>
    notifyStableRelease({ ...notify, channel: name, revision }, request),
  );
  const probes = [
    check("signed fallback", () => matches(raw + "-v2.json", decision)),
    check("v2 API", () =>
      matches(new URL(`v2/${name}/manifest`, notify.url).href, decision),
    ),
  ];
  if (name === "stable") {
    const sha = createHash("sha1")
      .update(`blob ${Buffer.byteLength(pointer)}\0`)
      .update(pointer)
      .digest("hex");
    await check("legacy refresh and SSE acknowledgement", () =>
      notifyStableRelease({ ...notify, revision: sha }, request),
    );
    probes.push(
      check("GitHub Latest", () =>
        repository.setLatest(build, state.stable.pausedAt ?? revision),
      ),
      check("legacy fallback", () => matches(raw + ".json", pointer)),
      check("legacy API", () =>
        probe(new URL("manifest", notify.url).href, async (response) =>
          build
            ? isDeepStrictEqual(await response.json(), JSON.parse(pointer))
            : response.status === 204,
        ),
      ),
      check("website, Apple Silicon and Intel", () =>
        probe("https://crystal.design/download?for=mac", async (response) => {
          checkDownloadPage(await response.text(), build);
          return true;
        }),
      ),
    );
    if (build)
      for (const arch of macosArchitectures) {
        const asset = build.installers[arch];
        const url = `https://github.com/crystal-inc/crystal-releases/releases/download/stable-${build.buildId}/${asset.name}`;
        probes.push(
          check(`public ${arch} DMG`, async () => {
            const response = await request(url, {
              signal: AbortSignal.timeout(120000),
            });
            if (!response.ok || !response.body) throw new Error("DMG missing");
            const hash = createHash("sha256");
            let bytes = 0;
            for await (const chunk of response.body) {
              hash.update(chunk);
              bytes += chunk.length;
            }
            if (bytes !== asset.size || hash.digest("hex") !== asset.sha256)
              throw new Error("DMG mismatch");
          }),
        );
      }
  }
  await Promise.all(probes);
  return !failed;
}
