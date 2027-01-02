import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { build, bytes } from "./fixtures.ts";
import { checkDownloadPage, reconcile } from "../distribution.ts";
import { stateSchema } from "../state.ts";

const notify = {
  url: "https://api.crystal.design/app-updates/notify",
  oidcUrl: "https://issuer.example/token",
  oidcToken: "test",
};
const base =
  "https://github.com/crystal-inc/crystal-releases/releases/download/stable-123/";
const links = Object.values(build.installers).map((item) => base + item.name);
const html = links.map((link) => `<a href="${link}">Download</a>`).join("");
const paused = "The Mac installers are temporarily unavailable.";

test("website requires both exact installers and no stale or hardcoded fallback", () => {
  checkDownloadPage(html, build);
  checkDownloadPage(paused, null);
  assert.throws(() => checkDownloadPage("", null));
  assert.throws(() => checkDownloadPage(paused + html, null));
  assert.throws(() => checkDownloadPage(links[0]!, build));
  assert.throws(() =>
    checkDownloadPage(
      html + html.replaceAll("stable-123", "stable-111"),
      build,
    ),
  );
});

for (const stopped of [false, true])
  test(`reconciliation retries stale edges and checks both OIDC acknowledgements (paused=${stopped})`, async () => {
    const pointer = JSON.stringify(
      stopped ? { stopped: true } : { version: build.version },
    );
    const envelope = JSON.stringify({
      decision: "encoded",
      decisionSignature: "signature",
    });
    const state = stateSchema.parse({
      highestStable: build.version,
      minimumVersion: "0.1.0",
      blockedBuilds: stopped ? ["123"] : [],
      allocations: [
        {
          buildId: build.buildId,
          sourceCommit: build.sourceCommit,
          version: build.version,
          buildNumber: 1,
          nightlyNumber: 1,
          buildDate: build.buildDate,
          decisionPublicKey: build.decisionPublicKey,
        },
      ],
      stable: {
        revision: 7,
        target: stopped ? null : build.buildId,
        history: ["123"],
      },
      nightly: { revision: 0, target: null, history: [] },
    });
    const sha = createHash("sha1")
      .update(`blob ${pointer.length}\0`)
      .update(pointer)
      .digest("hex");
    let raw = 0;
    let latest = 0;
    let downloads = 0;
    const reports: string[] = [];
    const notifications: string[] = [];
    const result = await reconcile(
      {
        state,
        build: stopped ? null : build,
        name: "stable",
        notify,
        repository: {
          async setLatest(item) {
            assert.deepEqual(item, stopped ? null : build);
            latest++;
          },
        },
        files: {
          "channels/stable.json": pointer,
          "channels/stable-v2.json": envelope,
        },
        report: async (line) => {
          reports.push(line);
        },
      },
      async (url, init) => {
        const dest = new URL(String(url));
        if (dest.origin === "https://issuer.example") {
          assert.equal(dest.searchParams.get("audience"), notify.url);
          return Response.json({ value: "jwt" });
        }
        if (init?.method === "POST") {
          notifications.push(dest.href);
          return Response.json({ revision: dest.search ? 7 : sha });
        }
        if (dest.href.endsWith("/stable-v2.json"))
          return new Response(++raw === 1 ? "{}" : envelope);
        if (dest.href.endsWith("/stable.json")) return new Response(pointer);
        if (dest.href.endsWith("/v2/stable/manifest"))
          return new Response(envelope);
        if (dest.href.endsWith("/manifest"))
          return stopped
            ? new Response(null, { status: 204 })
            : new Response(pointer);
        if (dest.href === "https://crystal.design/download?for=mac")
          return new Response(stopped ? paused : html);
        if (links.includes(dest.href)) {
          downloads++;
          return new Response(bytes);
        }
        throw new Error("Unexpected distribution path");
      },
      async () => {},
    );
    assert.equal(result, true, reports.join("\n"));
    assert.deepEqual(notifications, [
      notify.url + "?channel=stable&v=2",
      notify.url,
    ]);
    assert.equal(latest, 1);
    assert.equal(raw, 2);
    assert.equal(downloads, stopped ? 0 : 2);
  });
