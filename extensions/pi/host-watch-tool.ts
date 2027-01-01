// host_watch: the Pi face of host-watch/. Shell, ssh, file and plain-cadence watches run by
// systemd user timers on this host, so they outlive the session that armed them.
// watch_arm stays the tool for HTTP and peon conditions run by Mischief.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import nodePath from "node:path";

import { Effect, Schema } from "effect";

import { prompt } from "../../src/compile.ts";
import type { Prompt } from "../../src/compile.ts";
import { arm, cancel, list, shortHostname, showArmDelivery, showListing, showStatus, status } from "../../host-watch/cli.ts";
import type { Caller, Host } from "../../host-watch/cli.ts";
import { FIRES, NotAllowedError, RefusedError, mayActAs, roundInterval } from "../../host-watch/core.ts";
import type { ArmRequest } from "../../host-watch/core.ts";
import { NonBlank, decodeToolParams } from "./tool-params.ts";
import type { ToolOutput } from "./tools.ts";
import type { MovableUntil, UntilPort } from "./watch-until.ts";

const DEBUG = "read extensions/pi/host-watch-tool.ts and host-watch/ in joelhooks/peons";

const Names = Schema.Array(Schema.String);
const Arm = Schema.Struct({
  action: Schema.Literal("arm"),
  cc: Schema.optionalKey(Names),
  checkTimeoutSeconds: Schema.optionalKey(Schema.Int),
  condition: Schema.optionalKey(NonBlank),
  cwd: Schema.optionalKey(NonBlank),
  dedupe: Schema.optionalKey(Schema.Boolean),
  dedupeOn: Schema.optionalKey(Schema.Literal("output")),
  fire: Schema.optionalKey(Schema.Literals(FIRES)),
  first: Schema.optionalKey(Schema.Literals(["now", "afterInterval"])),
  heavy: Schema.optionalKey(Schema.Boolean),
  host: Schema.optionalKey(NonBlank),
  id: Schema.optionalKey(NonBlank),
  intervalSeconds: Schema.optionalKey(Schema.Int),
  kind: Schema.optionalKey(Schema.Literals(["once", "repeat"])),
  label: Schema.optionalKey(NonBlank),
  message: Schema.String,
  onCalendar: Schema.optionalKey(NonBlank),
  owner: Schema.optionalKey(NonBlank),
  quiet: Schema.optionalKey(Schema.Boolean),
  summary: Schema.String,
  timeoutSeconds: Schema.optionalKey(Schema.Int),
  to: Schema.optionalKey(Names),
});
const FromUntil = Schema.Struct({
  action: Schema.Literal("arm"),
  fromUntil: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.optionalKey(NonBlank),
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
const Status = Schema.Struct({ action: Schema.Literal("status"), id: NonBlank });
const Cancel = Schema.Struct({ action: Schema.Literal("cancel"), id: NonBlank });
const List = Schema.Struct({ action: Schema.Literal("list"), owner: Schema.optionalKey(NonBlank) });
const Input = Schema.Union([FromUntil, Arm, Status, Cancel, List]);
const SHAPE = '{ action: "arm", summary, message, intervalSeconds | onCalendar, condition?, host?, fire?, kind?, to?, cc?, quiet?, timeoutSeconds?, owner? } | { action: "arm", fromUntil, timeoutSeconds? } | { action: "list", owner? } | { action: "status" | "cancel", id }';

export interface HostWatchDeps {
  readonly host: Host;
  /** This session's Rat King name. */
  readonly self: Effect.Effect<string, Prompt>;
  readonly until: UntilPort;
  /** The session's working directory: an omitted or relative pi-until cwd resolves against it, as pi-until does. */
  readonly cwd: string;
}

const refuse = (did: string, why: string, fix: string, tag = "HostWatchRefused") => prompt({ accepted: SHAPE, debug: DEBUG, did, fix, tag, why });

/** Run a host-watch call; interrupting the tool call aborts the signal it gets. */
const attempt = <A>(did: string, run: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({
  catch: (error) => error instanceof RefusedError ? refuse(did, error.message, error.fix, error instanceof NotAllowedError ? "NotOwner" : "HostWatchRefused") : refuse(did, error instanceof Error ? error.message : String(error), "check `systemctl --user status` and ~/.local/state/host-watch, then retry", "HostWatchFailed"),
  try: run,
});

/** A pi-until watch as a host-watch arm request. Pure, so the move is testable without Pi. */
/** The summary: quickRef, or the label when quickRef is missing or blank. */
const summaryOf = (quickRef: string | undefined, label: string) => (quickRef === undefined || quickRef.trim() === "" ? label : quickRef).slice(0, 280);
/** pi-until expands ~ and ~/ to the home directory, runs an omitted cwd in the session cwd, and resolves a relative one against it. */
const expandHome = (cwd: string, home: string) => {
  if (cwd === "~") {return home;}
  return cwd.startsWith("~/") ? nodePath.join(home, cwd.slice(2)) : cwd;
};
const cwdOf = (command: string | undefined, cwd: string | undefined, sessionCwd: string, home = homedir()) => (command === undefined ? undefined : nodePath.resolve(sessionCwd, expandHome(cwd ?? ".", home)));

export const requestFromUntil = ({ receipt, definition, sessionId }: MovableUntil, owner: string, now: number, sessionCwd: string, timeoutSeconds?: number): ArmRequest | { readonly reason: string } => {
  if (receipt.deliveryPending) {return { reason: "it has a pending wake; handle that wake, then move it" };}
  if (receipt.kind === "until" && definition.command === undefined) {return { reason: "it has no predicate" };}
  const asked = Math.ceil(receipt.intervalMs / 1000);
  if (asked < 60) {return { reason: "its interval is under host-watch's 60s minimum" };}
  // Calendar timers repeat evenly within an hour or a day; round up to the next such interval.
  const intervalSeconds = roundInterval(asked);
  if (intervalSeconds === undefined) {return { reason: "its interval is over a day, which a calendar timer can't repeat evenly; arm host_watch with onCalendar instead" };}
  const remaining = receipt.expiresAt === undefined ? undefined : Math.floor((Date.parse(receipt.expiresAt) - now) / 1000);
  if (remaining !== undefined && (!Number.isSafeInteger(remaining) || remaining <= 0)) {return { reason: "its expiry is invalid or has passed" };}
  // pi-until forces an expiry on every recurring watch, which is why desks re-arm them daily.
  // An explicit timeoutSeconds replaces the carried-over expiry; without one, the remainder carries.
  const timeout = timeoutSeconds ?? remaining;
  const refs = (definition.contextRefs ?? []).flatMap((ref) => {
    if (typeof ref !== "object" || ref === null) {return [];}
    const { label, target } = ref as { readonly label?: unknown; readonly target?: unknown };
    return typeof label === "string" && typeof target === "string" ? [`- ${label}: ${target}`] : [];
  });
  const instruction = definition.instruction ?? receipt.label;
  const recurring = receipt.kind === "recurring";
  return {
    checkTimeoutSeconds: definition.checkTimeoutMs === undefined ? undefined : Math.max(1, Math.ceil(definition.checkTimeoutMs / 1000)),
    condition: definition.command,
    cwd: cwdOf(definition.command, definition.cwd, sessionCwd),
    // pi-until wakes on every passing tick of a recurring gate; an until watch fires once.
    dedupe: !recurring,
    fire: "success",
    first: recurring ? "afterInterval" : "now",
    id: `hw-${createHash("sha256").update(JSON.stringify([sessionId, receipt.id])).digest("hex").slice(0, 10)}`,
    intervalSeconds,
    kind: recurring ? "repeat" : "once",
    label: receipt.label,
    message: refs.length === 0 ? instruction : `${instruction}\n\nContext:\n${refs.join("\n")}`,
    owner,
    quiet: receipt.wake === "notify",
    source: { fromUntil: receipt.id, session: sessionId },
    summary: summaryOf(definition.quickRef, receipt.label),
    timeoutSeconds: timeout,
    to: [owner],
  };
};

const ok = (data: unknown, text: string): ToolOutput => ({ data, isError: false, text });

export const makeHostWatchTool = ({ cwd, host, self, until }: HostWatchDeps) => (raw: unknown): Effect.Effect<ToolOutput> => Effect.gen(function* hostWatchGen() {
  const input = yield* Effect.fromResult(decodeToolParams(Input, raw)).pipe(Effect.mapError(() => refuse("called host_watch", "the arguments do not match its schema", `call host_watch with ${SHAPE}`, "ParamsRefused")));
  const me = yield* self;
  const caller: Caller = { kind: "desk", name: me };
  if (input.action === "list") {
    // Other desks' watches show only id, owner, label and next run.
    const listing = yield* attempt("listed host watches", async () => await list(host, caller, input.owner));
    const count = listing.watches.length + listing.others.length;
    return ok(listing, count === 0 ? "No host watches match." : [`Host watches (${count}):`, showListing(listing)].join("\n"));
  }
  if (input.action === "status") {
    const shown = yield* attempt(`read host watch ${input.id}`, async () => await status(host, input.id, caller));
    return ok(shown, showStatus(shown));
  }
  if (input.action === "cancel") {
    // An interrupted call aborts the lock wait, and nothing is cancelled later.
    const done = yield* attempt(`cancelled host watch ${input.id}`, async (signal) => await cancel(host, input.id, caller, signal));
    return ok(done, `${input.id} · ${done.state.status}; timer disabled and units removed.`);
  }
  const owner = input.owner ?? me;
  if (!mayActAs(me, owner)) {return yield* refuse("armed a host watch", `this session is ${me} and may arm only as itself`, "drop owner, or ask peons/desk or switchboard to arm it", "NotOwner");}
  if ("fromUntil" in input) {
    const live = yield* until.movable(input.fromUntil, "host_watch");
    const request = requestFromUntil(live, owner, host.now(), cwd, input.timeoutSeconds);
    if ("reason" in request) {return yield* refuse(`moved pi-until ${input.fromUntil}`, `${request.reason}; it stays in pi-until`, "handle the reason, or arm host_watch directly with the same condition");}
    const armed = yield* attempt(`moved pi-until ${input.fromUntil}`, async () => await arm(host, request, caller));
    // The host watch now owns the cadence, so a recurring watch that already delivered is cancelled too.
    const migration = yield* until.cancelIfRunning(input.fromUntil, { allowDelivered: true });
    const receipt = {
      cancelled: `Cancelled pi-until ${input.fromUntil} after the host watch armed.`,
      settled: `pi-until ${input.fromUntil} settled during the move; nothing local was cancelled. Check for a queued wake.`,
      unconfirmed: `Could not confirm cancelling pi-until ${input.fromUntil}. Check until({ action: "list" }) and cancel the session copy once any pending wake is handled.`,
    }[migration];
    const asked = Math.ceil(live.receipt.intervalMs / 1000);
    const rounded = request.intervalSeconds === asked ? "" : `\nIts ${asked}s interval runs every ${request.intervalSeconds ?? 0}s here (calendar timers repeat evenly within an hour or a day).`;
    return ok({ ...armed, fromUntil: input.fromUntil, migration }, `Armed host watch ${armed.definition.id} · ${armed.definition.label}${showArmDelivery(armed)}\n${receipt}${rounded}`);
  }
  const { action: _action, ...request } = input;
  const armed = yield* attempt("armed a host watch", async () => await arm(host, { ...request, owner }, caller));
  return ok(armed, `${armed.created ? "Armed" : "Already armed"} host watch ${armed.definition.id} · ${armed.definition.label}. It runs from a systemd user timer on ${shortHostname(host)}; inspect with host_watch({ action: "status", id: "${armed.definition.id}" }).${showArmDelivery(armed)}`);
}).pipe(Effect.catchTags({ Prompt: (refused) => Effect.succeed<ToolOutput>({ data: { tag: refused.tag }, isError: true, text: refused.message }) }));
