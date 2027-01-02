import { z } from "zod";
import {
  buildIdSchema,
  identitySchema,
  versionSchema,
  type BuildRecord,
  type ReleaseChannel,
} from "./channels.ts";
import { bumpVersion, compareVersions, type VersionBump } from "./versions.ts";

export const channels = ["nightly", "stable"] as const;
const allocationSchema = identitySchema
  .extend({
    version: versionSchema,
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
  })
  .strict();
const pairSchema = z
  .object({
    from: buildIdSchema,
    to: buildIdSchema,
    purpose: z.enum(["rollback", "switch"]),
    evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export const policySchema = z
  .object({
    minimumVersion: versionSchema,
    pairs: z.array(pairSchema),
  })
  .strict();
type Policy = z.infer<typeof policySchema>;
const channelState = z
  .object({
    revision: z.number().int().safe().nonnegative(),
    target: buildIdSchema.nullable(),
    history: z.array(buildIdSchema),
    fallback: pairSchema.optional(),
    pausedAt: z.number().int().safe().positive().optional(),
    lastRun: buildIdSchema.optional(),
    previous: buildIdSchema.nullable().optional(),
  })
  .strict();
export const stateSchema = z
  .object({
    highestStable: versionSchema,
    minimumVersion: versionSchema,
    allocations: z.array(allocationSchema),
    blockedBuilds: z.array(buildIdSchema),
    nightly: channelState,
    stable: channelState,
  })
  .strict()
  .superRefine((state, ctx) => {
    const ids = new Set<string>();
    const counts = new Map<string, number>();
    for (const [index, entry] of state.allocations.entries()) {
      const ordinal = (counts.get(entry.version) ?? 0) + 1;
      counts.set(entry.version, ordinal);
      if (
        entry.nightlyNumber !== ordinal ||
        ids.has(entry.buildId) ||
        entry.buildNumber !== index + 1
      )
        ctx.addIssue({ code: "custom", message: "Corrupt build sequence" });
      ids.add(entry.buildId);
    }
    for (const name of channels) {
      const { target, history, revision } = state[name];
      if (
        history.some((id) => !ids.has(id)) ||
        (target &&
          (!revision ||
            !history.includes(target) ||
            state.blockedBuilds.includes(target)))
      )
        ctx.addIssue({
          code: "custom",
          message: "Invalid active build or channel history",
        });
    }
  });
export type State = z.infer<typeof stateSchema>;
type Allocation = z.infer<typeof allocationSchema>;
export function allocate(
  state: State,
  input: Pick<Allocation, "buildId" | "sourceCommit" | "decisionPublicKey"> & {
    createdAt: string;
    bump: VersionBump;
  },
) {
  const existing = state.allocations.find(
    (entry) => entry.buildId === input.buildId,
  );
  if (existing) {
    if (
      existing.sourceCommit !== input.sourceCommit ||
      existing.decisionPublicKey !== input.decisionPublicKey
    )
      throw new Error("Retry identity changed");
    return existing;
  }
  const last = state.allocations.at(-1);
  if (last && BigInt(input.buildId) <= BigInt(last.buildId))
    throw new Error("Obsolete build request");
  const created = new Date(
    z.string().datetime({ offset: true }).parse(input.createdAt),
  );
  const version =
    last && compareVersions(last.version, state.highestStable) > 0
      ? last.version
      : bumpVersion(state.highestStable, input.bump);
  const allocation = allocationSchema.parse({
    buildId: input.buildId,
    sourceCommit: input.sourceCommit,
    decisionPublicKey: input.decisionPublicKey,
    version,
    nightlyNumber:
      state.allocations.filter((entry) => entry.version === version).length + 1,
    buildNumber: state.allocations.length + 1,
    buildDate: created.toISOString().slice(0, 10).replaceAll("-", ""),
  });
  state.allocations.push(allocation);
  return allocation;
}

export type Change =
  | { kind: "publish"; channel: ReleaseChannel; build: BuildRecord }
  | { kind: "rollback"; channel: ReleaseChannel }
  | { kind: "renew" };

function fallback(state: State, name: ReleaseChannel, policy: Policy) {
  const { target, history } = state[name];
  if (!target) return;
  for (const id of history.slice(0, history.indexOf(target)).reverse()) {
    const pair = policy.pairs.find(
      (p) => p.purpose === "rollback" && p.from === target && p.to === id,
    );
    if (
      pair &&
      !state.blockedBuilds.includes(id) &&
      compareVersions(lookup(state, id).version, policy.minimumVersion) >= 0
    )
      return pair;
  }
}

export function lookup(state: State, id: string) {
  const entry = state.allocations.find((item) => item.buildId === id);
  if (!entry) throw new Error("Unknown build");
  return entry;
}

export function matchesReservation(
  reservation: Allocation,
  build: BuildRecord,
) {
  return Object.entries(reservation).every(
    ([field, value]) => build[field as keyof BuildRecord] === value,
  );
}

export function planChange(
  current: State,
  policy: Policy,
  action: Change,
  run: string,
  dispatched: State,
) {
  const state = structuredClone(current);
  if (compareVersions(policy.minimumVersion, state.minimumVersion) < 0)
    throw new Error("Security floor cannot decrease");
  state.minimumVersion = policy.minimumVersion;
  const changed: ReleaseChannel[] = [];
  function point(name: ReleaseChannel, target: string | null) {
    const track = state[name];
    track.previous = track.target;
    track.target = target;
    track.revision++;
    track.lastRun = run;
    track.pausedAt = target ? undefined : (track.pausedAt ?? track.revision);
    if (target && !track.history.includes(target)) track.history.push(target);
    track.fallback = fallback(state, name, policy);
    changed.push(name);
  }
  if (action.kind === "renew") {
    for (const name of channels) {
      const track = state[name];
      if (!track.revision) continue;
      const target = track.target;
      point(
        name,
        target &&
          compareVersions(
            lookup(state, target).version,
            policy.minimumVersion,
          ) >= 0
          ? target
          : null,
      );
    }
  } else {
    const name = action.channel;
    if (action.kind === "rollback" || name === "stable") {
      const expected = dispatched[name];
      if (
        expected.revision !== current[name].revision ||
        expected.target !== current[name].target
      )
        throw new Error(
          "Channel changed after dispatch. Start a new operation.",
        );
    }
    if (action.kind === "rollback") {
      const source = state[name].target;
      if (!source) throw new Error("No active v2 build to withdraw");
      state.blockedBuilds.push(source);
      for (const other of channels) {
        if (state[other].target === source)
          point(other, fallback(state, other, policy)?.to ?? null);
        else if (state[other].fallback?.to === source)
          state[other].fallback = fallback(state, other, policy);
      }
    } else {
      const build = action.build;
      const id = build.buildId;
      const reservation = lookup(state, id);
      if (!matchesReservation(reservation, build))
        throw new Error("Build differs from reservation");
      if (
        state.blockedBuilds.includes(id) ||
        compareVersions(build.version, policy.minimumVersion) < 0 ||
        compareVersions(build.version, state.highestStable) <= 0
      )
        throw new Error("Revoked, obsolete or previously promoted version");
      if (name === "stable") {
        if (!state.nightly.history.includes(id))
          throw new Error("Not a verified Nightly");
        state.highestStable = build.version;
      } else {
        const last = state.nightly.history.at(-1);
        if (last && lookup(state, last).buildNumber >= reservation.buildNumber)
          throw new Error("Obsolete Nightly");
      }
      point(name, id);
    }
  }
  return { state: stateSchema.parse(state), changed };
}

export function authorizedSources(
  state: State,
  policy: Policy,
  name: ReleaseChannel,
  purpose: "rollback" | "switch",
) {
  const { target, history } = state[name];
  if (!target) return [];
  const other = name === "stable" ? "nightly" : "stable";
  return [
    ...new Set(
      policy.pairs
        .filter(
          (p) =>
            p.purpose === purpose &&
            p.to === target &&
            (purpose === "rollback"
              ? history.includes(p.from) && state.blockedBuilds.includes(p.from)
              : state[other].history.includes(p.from) &&
                !state.blockedBuilds.includes(p.from)) &&
            lookup(state, p.from).buildNumber >
              lookup(state, target).buildNumber,
        )
        .map((p) => p.from),
    ),
  ];
}
