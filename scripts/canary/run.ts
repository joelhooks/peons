import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { Schema } from "effect";

import { muster } from "./muster.ts";
import { exporter, PeonId, Sha, worker, Workspace } from "./protocol.ts";
import { ExportReceipt, sha256, verifyDiskReceipt } from "./receipt.ts";

const ref = "refs/heads/canary-e-result";
const changedPath = "test/peon-swarm.test.ts";
const gate = ["pnpm lint", "pnpm typecheck", "pnpm test"];
const Check = Schema.Struct({ detail: Schema.String, name: Schema.String, outcome: Schema.Literals(["pass", "fail", "skip"]) });
const Result = Schema.fromJsonString(Schema.Struct({ base: Sha, bundleBase64: Schema.String, checks: Schema.Array(Check), head: Sha, summary: Schema.String }));
const PacketID = Schema.String.check(Schema.isPattern(/^peon-[a-f0-9]{64}$/u));
const Packet = Schema.Struct({
  id: PacketID,
  landedAs: Schema.NullOr(Sha),
  peon: Schema.Struct({ box: PeonId, exportReceipts: Schema.Array(ExportReceipt), head: Sha, peon: PeonId }),
  state: Schema.String,
  verification: Schema.NullOr(Schema.Struct({ checks: Schema.Array(Check), paths: Schema.Array(Schema.String) })),
});
const LiveState = Schema.fromJsonString(Schema.Struct({ head: Sha, mode: Schema.Literal("--live"), packet: PacketID, peon: PeonId, receipt: ExportReceipt }));

const required = (name: string) => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`Set ${name} before running canary E.`);
  }
  return value;
};

const absolute = (name: string) => {
  const value = required(name);
  if (!path.isAbsolute(value)) {
    throw new Error(`${name} needs an absolute local path.`);
  }
  return value;
};

const config = () => ({ lane: required("CANARY_LANE"), musterRoot: absolute("CANARY_MUSTER_ROOT"), repo: absolute("CANARY_REPO") });
const save = async (file: string, data: unknown) => {
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
};
const hasPending = (pending: object | null | undefined) => pending !== null && pending !== undefined;
const step = (name: string, fields: object) => { console.log(JSON.stringify({ step: name, ...fields })); };
const git = (repo: string, ...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], { cwd: repo, encoding: "utf-8", timeout: 60_000 }).trim();

const taskText = (brief: string, base: string) => `${brief.trim()}

Canary transport contract:
- Verify the checkout starts at ${base} before editing. Work only on ${changedPath}.
- Run ${gate.join(", ")} in the box. Record each real outcome and short evidence; include the result of the planted swarm test and whether schemaSyncInEffect is gone. A failed, missing or skipped check is not a pass.
- Make one commit on branch canary-e-result, directly on that base. Leave the working tree clean; no push.
- Make a git bundle outside the checkout: git bundle create <scratch-file> ${ref} ^${base}. Use base64 without line wraps. Return exactly one JSON object, with no preamble: {"base":"...","head":"...","summary":"...","checks":[{"name":"pnpm lint","outcome":"pass","detail":"..."},{"name":"pnpm typecheck","outcome":"pass","detail":"..."},{"name":"pnpm test","outcome":"pass","detail":"..."}],"bundleBase64":"..."}. Return the actual bundle bytes, not a filename or illustrative value. Do not disclose transcripts, environment, or credentials.
`;

const codeInBox = async (input: { box: Awaited<ReturnType<typeof worker>>; peon: string; base: string; brief: string }) => {
  const { base, box, brief, peon } = input;
  const workspace = Schema.decodeSync(Workspace)({ repo: "joelhooks/peons", sha: base });
  const spawn = await box.report("spawnPeon", { overrides: { model: "opus", workspace }, peonId: peon, template: { name: "full", version: 1 } });
  if (spawn.peonId !== peon || spawn.state !== "idle" || spawn.fault !== null || hasPending(spawn.pending) || spawn.resolvedTemplate.workspace.sha !== base) {
    throw new Error("Spawn did not yield the requested idle full-tools Opus box at the pinned SHA.");
  }
  step("spawn", { base, box: peon });
  const turn = await box.report("promptPeon", { peonId: peon, requestId: `${peon}-coding`, text: taskText(brief, base) });
  if (turn.peonId !== peon || turn.state !== "idle" || turn.fault !== null || hasPending(turn.pending) || turn.resolvedTemplate.workspace.sha !== base || turn.lastTurn?.exit !== 0 || turn.lastTurn.model !== "claude-bridge/claude-opus-5-5" || turn.lastTurn.toolCalls.length === 0) {
    throw new Error("Coding turn did not finish on the requested Opus box; inspect it before retrying.");
  }
  return turn.lastTurn.output.trim();
};

const verifyBundle = async (input: { base: string; dir: string; output: string; repo: string }) => {
  const { base, dir, output, repo } = input;
  const unwrapped = /^```(?:json)?\s*\n(?<body>[\s\S]+)\n```$/u.exec(output)?.groups?.body;
  const result = Schema.decodeSync(Result)(unwrapped ?? output);
  if (result.base !== base || result.head === base || result.summary.trim() === "" || result.checks.length !== gate.length || !gate.every(name => result.checks.some(check => check.name === name && check.outcome === "pass" && check.detail.trim() !== ""))) {
    throw new Error("Coding report did not claim every required check passed at the pinned base.");
  }
  const bytes = Buffer.from(result.bundleBase64, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== result.bundleBase64) {
    throw new Error("Coding report did not return a canonical base64 Git bundle.");
  }
  const bundlePath = path.join(dir, "result.bundle");
  await writeFile(bundlePath, bytes, { flag: "wx", mode: 0o600 });
  git(repo, "bundle", "verify", bundlePath);
  if (git(repo, "bundle", "list-heads", bundlePath) !== `${result.head} ${ref}`) {
    throw new Error("Bundle does not advertise exactly the reported head on the canary ref.");
  }
  const scratch = path.join(dir, "proof.git");
  git(repo, "clone", "--quiet", "--shared", "--bare", "--", repo, scratch);
  git(scratch, "fetch", "--quiet", "--no-tags", "--", bundlePath, ref);
  if (git(scratch, "rev-list", "--parents", "-n", "1", result.head) !== `${result.head} ${base}` || git(scratch, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", base, result.head) !== changedPath) {
    throw new Error("Bundle must contain one direct child of the pinned base and change only the canary test.");
  }
  return { base, bundle: { path: bundlePath, sha256: sha256(bytes) }, checks: result.checks, head: result.head, repo, summary: result.summary };
};

const run = async (mode: "--dry-run" | "--live") => {
  const owner = config();
  const peon = `canary-e-${randomBytes(12).toString("hex")}`;
  step("start", { mode, requestedBox: peon, runId: peon });
  const base = Schema.decodeSync(Sha)(git(owner.repo, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}"));
  if (git(owner.repo, "ls-remote", "--exit-code", "origin", "refs/heads/main") !== `${base}\trefs/heads/main`) {
    throw new Error("Local origin/main is stale; fetch the current origin/main in the source checkout before retrying.");
  }
  const brief = await readFile(absolute("CANARY_TASK"), "utf-8");
  if (brief.trim() === "") {
    throw new Error("CANARY_TASK is empty.");
  }
  muster(owner, { action: "preflight" });
  if (mode === "--dry-run" && process.env.CANARY_CUSTODY_OFF !== "1") {
    throw new Error("Confirm the deployed manager has custody disabled before a dry run.");
  }
  const archive = exporter();
  const box = await worker();
  const dir = path.join(absolute("CANARY_STATE"), peon);
  // CANARY_STATE is a private local directory, never a custody share.
  await mkdir(dir, { mode: 0o700 });
  const output = await codeInBox({ base, box, brief, peon });
  const result = await verifyBundle({ base, dir, output, repo: owner.repo });
  const { input, verified } = await recordPacket({ dir, owner, peon, result });
  const sleeping = await box.report("hibernatePeon", { peonId: peon, requestId: `${peon}-hibernate` });
  if (sleeping.state !== "hibernated" || sleeping.peonId !== peon || sleeping.fault !== null || hasPending(sleeping.pending)) {
    throw new Error("Box did not reach hibernated state. Inspect the box; do not call export or destroy.");
  }
  step("hibernate", { box: peon, state: sleeping.state });
  if (mode === "--dry-run") {
    step("dry_export", { box: peon, ...await archive.dry(peon) });
    return;
  }
  const receipt = await archive.live(peon);
  const proof = await verifyDiskReceipt(peon, receipt, receipt.location);
  await save(path.join(dir, "run.json"), { head: result.head, mode, packet: verified.id, peon, receipt });
  await save(path.join(dir, "attach-receipt.json"), { lane: owner.lane, result: { ...input, exportReceipt: receipt } });
  step("live_export", { box: peon, bytes: proof.bytes, files: proof.files, packet: verified.id, receipt: receipt.location });
  console.log(`waiting on Hoover's OK: ${receipt.location}`);
};

const recordPacket = async (evidence: { dir: string; owner: ReturnType<typeof config>; peon: string; result: Awaited<ReturnType<typeof verifyBundle>> }) => {
  const { dir, owner, peon, result } = evidence;
  const input = { ...result, box: peon, peon };
  await save(path.join(dir, "intake.json"), { lane: owner.lane, result: input });
  step("bundle", { box: peon, bundle: result.bundle.path, checks: result.checks, head: result.head });
  const intake = Schema.decodeUnknownSync(Packet)(muster(owner, { action: "intake", result: input }));
  step("packet_intake", { packet: intake.id, state: intake.state });
  if (intake.state !== "reported" || intake.peon.box !== peon || intake.peon.peon !== peon || intake.peon.head !== result.head) {
    throw new Error("Muster did not intake the expected fresh canary packet.");
  }
  const verified = Schema.decodeUnknownSync(Packet)(muster(owner, { action: "verify", id: intake.id }));
  if (verified.id !== intake.id || verified.state !== "verified" || verified.peon.box !== peon || verified.peon.head !== result.head || verified.verification?.paths.join("\n") !== changedPath || verified.verification.checks.length === 0 || verified.verification.checks.some(check => check.outcome !== "pass")) {
    throw new Error("Muster did not verify the expected packet and changed path.");
  }
  step("packet_verify", { checks: verified.verification.checks, packet: verified.id });
  return { input, verified };
};

const destroy = async (peon: string) => {
  if (process.env.CANARY_TEARDOWN_APPROVED !== "1") {
    throw new Error("Destroy requires explicit teardown authorization after Hoover's written OK.");
  }
  const owner = config();
  const state = Schema.decodeSync(LiveState)(await readFile(path.join(absolute("CANARY_STATE"), peon, "run.json"), "utf-8"));
  if (state.peon !== peon) {
    throw new Error("Live evidence belongs to a different box.");
  }
  const packet = Schema.decodeUnknownSync(Packet)(muster(owner, { action: "read", id: state.packet }));
  if (packet.state !== "committed" || packet.landedAs === null || packet.peon.box !== peon || packet.peon.peon !== peon || packet.peon.head !== state.head) {
    throw new Error("The matching Muster packet is not landed as committed; refusing to destroy.");
  }
  const { receipt } = state;
  const attached = packet.peon.exportReceipts.at(-1);
  if (attached?.id !== receipt.id || attached.sha256 !== receipt.sha256 || attached.location !== receipt.location || attached.mirror !== receipt.mirror) {
    throw new Error("The live receipt is not the packet's current custody evidence; refusing to destroy.");
  }
  const [primary, replica] = await Promise.all([verifyDiskReceipt(peon, receipt, receipt.location), verifyDiskReceipt(peon, receipt, receipt.mirror)]);
  const overlap = primary.root === replica.root || primary.root.startsWith(`${replica.root}${path.sep}`) || replica.root.startsWith(`${primary.root}${path.sep}`);
  if (overlap || primary.receiptSha256 !== replica.receiptSha256) {
    throw new Error("Primary and replica must be distinct and have identical verified receipts.");
  }
  const box = await worker();
  const result = await box.destroy({ landedHead: packet.landedAs, peonId: peon, requestId: `${peon}-landed-destroy` });
  if (result.peonId !== peon || result.exportReceipt.id !== receipt.id || result.exportReceipt.sha256 !== receipt.sha256) {
    throw new Error("Destroy acknowledgement does not match the box and replica-verified custody receipt.");
  }
  step("destroy", { box: peon, landedHead: packet.landedAs, packet: packet.id, replicaState: result.exportReceipt.replicaState });
};

try {
  const [mode, box, extra] = process.argv.slice(2);
  if ((mode === "--dry-run" || mode === "--live") && box === undefined) {
    await run(mode);
  } else if (mode === "--destroy" && box !== undefined && extra === undefined) {
    await destroy(Schema.decodeSync(PeonId)(box));
  } else {
    throw new Error("Usage: node scripts/canary/run.ts --dry-run | --live | --destroy <box>");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
