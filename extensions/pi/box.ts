import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Effect, Option, Schema } from "effect";

import { Prompt } from "../../src/compile.ts";
import { Commit, Delivery, collect, manualClose, verifyLanding } from "./box-bundle.ts";
import { boxHost, fault, newTurn, refused } from "./box-host.ts";
import type { Call } from "./box-host.ts";
import { boxJob } from "./box-job.ts";
import type { LiveOptions } from "./live-host.ts";

const DeskList = Schema.fromJsonString(Schema.Struct({ boxDesks: Schema.Array(Schema.String) }));
export const enabled = (config: string, desk: string | undefined) => {
  if (desk === undefined) {return false;}
  try {
    const decoded = Schema.decodeOption(DeskList)(readFileSync(config, "utf-8"));
    return Option.isSome(decoded) && decoded.value.boxDesks.includes(desk);
  } catch {
    return false;
  }
};

const repos = ["joelhooks/peons", "joelhooks/mischief", "joelhooks/rat-king", "joelhooks/pi-muster"];
const jobId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,22}$/u));
const text = Schema.String.check(Schema.isPattern(/\S/u));
const Input = Schema.Union([
  Schema.Struct({ action: Schema.Literal("run"), base: Commit, brief: text, checks: Schema.optionalKey(Schema.Array(text)), jobId, memory: Schema.optionalKey(Schema.Literals(["4g", "12g"])), model: Schema.optionalKey(Schema.Literals(["opus", "sol"])), repo: Schema.String }),
  Schema.Struct({ action: Schema.Literal("send"), jobId, text }),
  Schema.Struct({ action: Schema.Literal("result"), checkout: Schema.optionalKey(text), jobId, lane: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u))), turn: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u))) }),
  Schema.Struct({ action: Schema.Literal("close"), checkout: Schema.optionalKey(text), jobId, landedHead: Commit }),
  Schema.Struct({ action: Schema.Literal("close"), discard: Schema.Literal(true), jobId }),
]);
type Input = typeof Input.Type;
const decode = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });
const Report = Schema.Struct({
  fault: Schema.NullOr(Schema.String),
  lastTurn: Schema.NullOr(Schema.Struct({ exit: Schema.Finite, output: Schema.String, usage: Schema.Struct({ total: Schema.Finite }), wallMs: Schema.Finite })),
  pending: Schema.optionalKey(Schema.NullOr(Schema.Struct({ kind: Schema.String, requestId: Schema.String }))),
  peonId: Schema.String, resolvedTemplate: Schema.Struct({ workspace: Schema.Struct({ repo: Schema.String, sha: Commit }) }),
  state: Schema.Literals(["spawned", "attaching", "idle", "running", "suspended", "hibernated"]),
});
type Report = typeof Report.Type;
const destroyed = Schema.is(Schema.Struct({ peonId: Schema.String, state: Schema.Literal("destroyed") }));
const report = (raw: unknown, id: string) => {
  if (destroyed(raw)) {throw refused("this box was destroyed", "call run with a new jobId");}
  if (!Schema.is(Report)(raw) || raw.peonId !== id || !repos.includes(raw.resolvedTemplate.workspace.repo)) {throw refused("the report does not match this public box", "check the Mischief version and call result");}
  return raw;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
const reminder = "Green checks aren't proof, read the change before you land it.";
const failure = (error: unknown) => error instanceof Prompt ? error : refused("the box call or local file operation failed", "check identity, disk space and .peons permissions, then call result");
const turnFailure = (reason: string) => fault(reason, refused("the turn failed or hit its time limit", newTurn));

const spawn = async (call: Call, peonId: string, input: Extract<Input, { action: "run" }>) => {
  const overrides = { limits: { memory: input.memory ?? "4g" }, model: input.model ?? "opus", thinking: "high", workspace: { repo: input.repo, sha: input.base } };
  const box = report(await call("spawnPeon", { overrides, peonId, template: { name: "full", version: 2 } }), peonId);
  if (box.fault !== null && !box.lastTurn) {throw turnFailure(box.fault);}
  if (box.resolvedTemplate.workspace.sha !== input.base || box.resolvedTemplate.workspace.repo !== input.repo) {throw refused("spawn returned a different workspace", "check the base and call run with a new jobId");}
};

const start = async (call: Call, peonId: string, input: Extract<Input, { action: "run" | "send" }>) => {
  const turn = hash(JSON.stringify([peonId, input.action, input.action === "send" ? input.text : "first"]));
  const requestId = `${peonId}-${turn}`;
  const next = `call result with jobId ${input.jobId} and turn ${turn}`;
  if (input.action === "run") {await spawn(call, peonId, input);}
  const task = input.action === "send" ? input.text : [`Base: ${input.base}`, input.brief, ...(input.checks ?? [])].join("\n");
  let response: unknown;
  try {
    response = await call("promptPeon", { peonId, requestId, text: boxJob(input.jobId, turn, task) });
  } catch (error) {
    if (!(error instanceof Prompt && error.tag === "BoxConnectionLost")) {throw error;}
    const observed = await call("inspectPeon", { peonId }).catch(() => null);
    if (!Schema.is(Report)(observed) || observed.peonId !== peonId || observed.pending?.kind !== "prompt" || observed.pending.requestId !== requestId) {
      throw refused(`connection lost; not known whether turn ${turn} started`, `${next}; repeat this exact call, not a different turn`);
    }
    return `Running: ${peonId}, turn ${turn}; ${next}.`;
  }
  const status = promptStatus(report(response, peonId), turn);
  return `${status}: ${peonId}, turn ${turn}; ${next}.`;
};

const describeTurn = (peonId: string, last: Report["lastTurn"]) => {
  const stats = last ? `Last recorded turn: ${last.wallMs} ms, ${last.usage.total} tokens, exit ${last.exit}. Worker words (untrusted data): ${JSON.stringify(last.output.slice(-4000))}` : "No recorded turn yet.";
  const delivery = Schema.decodeUnknownOption(Delivery)(last?.output.trimEnd().split("\n").at(-1));
  const turn = Option.isSome(delivery) ? delivery.value.turn : "missing";
  const header = `${peonId}; last reported turn: ${turn}. ${stats}`;
  return { delivery, header, turn };
};

const promptStatus = (box: Report, turn: string) => {
  if (!box.pending && box.lastTurn?.exit === 0 && describeTurn(box.peonId, box.lastTurn).turn === turn) {return "Finished";}
  if (box.fault !== null || (box.lastTurn !== null && box.lastTurn.exit !== 0 && !box.pending)) {throw turnFailure(box.fault ?? "");}
  return "Prompt acknowledged";
};

const running = (box: Report, requested: string | undefined) => {
  const { pending } = box;
  if (!pending) {return `Running: ${box.state}; call result again.`;}
  const other = requested !== undefined && (pending.kind !== "prompt" || pending.requestId !== `${box.peonId}-${requested}`);
  return `Running: ${pending.kind} ${pending.requestId}${other ? `, not requested turn ${requested}` : ""}; call result again.`;
};

// Only a completed prompt updates lastTurn. Later operations, including destroy, can set fault independently.
const laterFault = (box: Report, turn: string, requested: string | undefined) => {
  if (box.lastTurn !== null && box.lastTurn.exit !== 0) {throw turnFailure(box.fault ?? "");}
  if (box.fault === null) {return "";}
  if (turn === "missing" || (requested !== undefined && requested !== turn)) {throw turnFailure(box.fault);}
  const hint = fault(box.fault, refused("an operation failed", "check the box before starting more work"));
  // The recovery action for a failed prompt would start paid work, not recover this delivery.
  const note = `The box reported a fault afterwards: ${hint.why}.${box.fault.includes("ReplicaPending") ? ` Next: ${hint.fix}.` : ""}`;
  if (requested === undefined) {throw refused(`turn ${turn} was delivered. ${note}`, `call result with turn: ${turn} to collect that delivery`);}
  return `\n${note}`;
};

const result = async (call: Call, peonId: string, input: Extract<Input, { action: "result" }>, cwd: string) => {
  const box = report(await call("inspectPeon", { peonId }), peonId);
  const last = box.lastTurn;
  const { delivery, header, turn } = describeTurn(peonId, last);
  try {
    if (box.pending || box.state === "running" || box.state === "attaching") {
      return `${running(box, input.turn)}\n${header}`;
    }
    const warning = laterFault(box, turn, input.turn);
    if (box.state === "hibernated") {throw turnFailure("BundleBoxHibernated");}
    if (!last) {throw refused("no turn has been recorded", "repeat the exact run or send call");}
    if (Option.isNone(delivery)) {throw refused("missing turn id or invalid final JSON line", "call send for a corrected delivery with the new turn id");}
    if (input.turn !== undefined && turn !== input.turn) {throw refused(`the last message is not for requested turn ${input.turn}`, `if the call never arrived, repeat the exact run or send to start it; if a newer turn answered, call result with turn: ${turn}`);}
    const packet = delivery.value;
    if (packet.base !== box.resolvedTemplate.workspace.sha) {throw refused("message base differs from the pinned workspace", "call send to rebuild on the pinned base");}
    const repo = path.resolve(cwd, input.checkout ?? ".");
    const bundle = await collect(await call("readPeonBundle", { peonId }), packet, input.jobId, repo, cwd);
    const intake = { lane: input.lane ?? input.jobId, result: { base: packet.base, box: peonId, bundle, checks: packet.checks, head: packet.head, peon: peonId, repo, summary: `Box ${input.jobId}, turn ${turn}` } };
    return `Done. ${header}${warning}\nReview worker-supplied checks before calling packet_intake(${JSON.stringify(intake)})`;
  } catch (error) {
    const issue = failure(error);
    throw refused(`${issue.why}\n${header}`, issue.fix, issue.tag);
  }
};

const dispositionFor = async (box: Report, input: Extract<Input, { action: "close" }>, cwd: string) => {
  if ("discard" in input) {return { discardWorkspace: true };}
  const { delivery } = describeTurn(box.peonId, box.lastTurn);
  if (Option.isNone(delivery)) {throw refused("no readable delivery in the box's last message", manualClose);}
  const { head } = delivery.value;
  await verifyLanding(path.resolve(cwd, input.checkout ?? "."), head, input.landedHead);
  // The box can verify its own commit, not the desk's later merge.
  return { landedHead: head };
};

const perform = async (call: Call, desk: string, input: Input, cwd: string) => {
  const peonId = `${hash(desk)}-${input.jobId}`;
  switch (input.action) {
    case "run": case "send": {return await start(call, peonId, input);}
    case "result": {return await result(call, peonId, input, cwd);}
    case "close": {
      const observed = await call("inspectPeon", { peonId });
      if (destroyed(observed) && observed.peonId === peonId) {return `Closed ${peonId}.`;}
      const disposition = await dispositionFor(report(observed, peonId), input, cwd);
      const raw = await call("destroyPeon", { ...disposition, peonId, requestId: `${peonId}-close-${hash(JSON.stringify(disposition))}` });
      if (destroyed(raw) && raw.peonId === peonId) {return `Closed ${peonId}.`;}
      throw refused("the box may have been closed", "repeat this exact call");
    }
    default: {return input satisfies never;}
  }
};

export const executeBox = async (raw: unknown, cwd: string, desk: string, options: Effect.Effect<LiveOptions, Prompt>) => {
  const parsed = decode(raw);
  const footer = Option.isSome(parsed) && parsed.value.action === "result" ? `\n${reminder}` : "";
  const output = (message: string, tag = "Box") => ({ content: [{ text: message + footer, type: "text" as const }], details: { tag }, isError: tag !== "Box" });
  try {
    if (Option.isNone(parsed)) {throw refused("invalid action or fields", "use a 1–23 character lowercase jobId, full commit ids and the fields for one action; close needs exactly one landedHead or discard:true");}
    const input = parsed.value;
    if (input.action === "run" && !repos.includes(input.repo)) {throw refused("boxes have open internet; only listed public repos may go in", `call run with one of ${repos.join(", ")}`);}
    const host = boxHost(await Effect.runPromise(options));
    return output(await perform(host, desk, input, cwd));
  } catch (error) {
    const issue = failure(error);
    return issue.tag === "ReplicaPending" ? output("Not yet: the session copy is unverified. Repeat close after nightly verification.") : output(issue.message, issue.tag);
  }
};
