import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { Schema } from "effect";

import { muster } from "./muster.ts";
import { changedPath, custodyPhase, gate, parseCommand, resultRef, runPhase } from "./phases.ts";
import type { Command } from "./phases.ts";
import { checkMirror, commandEnv } from "./process.ts";
import { PeonId, Sha, worker } from "./protocol.ts";
import { proveArchives, replicaInventory, sha256 } from "./receipt.ts";

const Check = Schema.Struct({ detail: Schema.String, name: Schema.String, outcome: Schema.Literals(["pass", "fail", "skip"]) });
const Result = Schema.fromJsonString(Schema.Struct({ base: Sha, bundleBase64: Schema.String, checks: Schema.Array(Check), head: Sha, summary: Schema.String }));
const PacketID = Schema.String.check(Schema.isPattern(/^peon-[a-f0-9]{64}$/u));
const Packet = Schema.Struct({
  id: PacketID,
  landedAs: Schema.NullOr(Sha),
  peon: Schema.Struct({ box: PeonId, head: Sha, peon: PeonId }),
  state: Schema.String,
  verification: Schema.NullOr(Schema.Struct({ checks: Schema.Array(Check), paths: Schema.Array(Schema.String) })),
});
const RunState = Schema.fromJsonString(Schema.Struct({ head: Sha, packet: PacketID, peonId: PeonId }));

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
    throw new Error(`${name} needs an absolute path.`);
  }
  return value;
};

const config = () => ({ lane: required("CANARY_LANE"), musterRoot: absolute("CANARY_MUSTER_ROOT"), repo: absolute("CANARY_REPO") });
const save = async (file: string, data: unknown) => {
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
};
const step = (name: string, fields: object) => { console.log(JSON.stringify({ step: name, ...fields })); };
const git = (repo: string, ...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], { cwd: repo, encoding: "utf-8", env: commandEnv(), timeout: 60_000 }).trim();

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
  if (git(repo, "bundle", "list-heads", bundlePath) !== `${result.head} ${resultRef}`) {
    throw new Error("Bundle does not advertise exactly the reported head on the canary ref.");
  }
  const scratch = path.join(dir, "proof.git");
  git(repo, "clone", "--quiet", "--shared", "--bare", "--", repo, scratch);
  git(scratch, "fetch", "--quiet", "--no-tags", "--", bundlePath, resultRef);
  if (git(scratch, "rev-list", "--parents", "-n", "1", result.head) !== `${result.head} ${base}` || git(scratch, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", base, result.head) !== changedPath) {
    throw new Error("Bundle must contain one direct child of the pinned base and change only the canary test.");
  }
  return { base, bundle: { path: bundlePath, sha256: sha256(bytes) }, checks: result.checks, head: result.head, repo, summary: result.summary };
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
  return verified;
};

const run = async (pin: string) => {
  const owner = config();
  const peonId = `canary-e-${randomBytes(12).toString("hex")}`;
  step("start", { peonId, pin, runId: peonId });
  const brief = await readFile(absolute("CANARY_TASK"), "utf-8");
  if (brief.trim() === "") {
    throw new Error("CANARY_TASK is empty.");
  }
  muster(owner, { action: "preflight" });
  const { run: box } = await worker();
  const dir = path.join(absolute("CANARY_STATE"), peonId);
  // CANARY_STATE is a private local directory, never a custody share.
  await mkdir(dir, { mode: 0o700 });
  await runPhase({ brief, peonId, pin }, {
    box,
    checkPin: base => {
      const main = checkMirror({ mirror: absolute("CANARY_MIRROR"), pin: base, sshHost: process.env.CANARY_MIRROR_SSH });
      git(owner.repo, "cat-file", "-e", `${base}^{commit}`);
      step("mirror_pin", { main, pin: base });
    },
    print: step,
    record: async (base, output) => {
      const result = await verifyBundle({ base, dir, output, repo: owner.repo });
      const packet = await recordPacket({ dir, owner, peon: peonId, result });
      await save(path.join(dir, "run.json"), { head: result.head, packet: packet.id, peonId });
      return { bundleSha: result.bundle.sha256, packetId: packet.id };
    },
  });
};

const custody = async (input: Extract<Command, { action: "custody" }>) => {
  if (process.env.CANARY_TEARDOWN_APPROVED !== "1") {
    throw new Error("Custody requires explicit authorization after Hoover's written OK.");
  }
  const { disposition, peonId } = input;
  const dir = path.join(absolute("CANARY_STATE"), peonId);
  const state = Schema.decodeSync(RunState)(await readFile(path.join(dir, "run.json"), "utf-8"));
  if (state.peonId !== peonId) {
    throw new Error("Run evidence belongs to a different box.");
  }
  const packet = Schema.decodeUnknownSync(Packet)(muster(config(), { action: "read", id: state.packet }));
  if (packet.peon.box !== peonId || packet.peon.peon !== peonId || packet.peon.head !== state.head) {
    throw new Error("Muster packet does not match the canary box and commit.");
  }
  if ("landedHead" in disposition && (packet.state !== "committed" || packet.landedAs !== disposition.landedHead)) {
    throw new Error("--landed-head must match the committed Muster landing.");
  }
  const box = await worker();
  const replica = await replicaInventory(absolute("CANARY_ARCHIVE_REPLICA"));
  const result = await custodyPhase(input, {
    destroy: async (id, selected) => {
      const requestId = `${id}-custody-${sha256(JSON.stringify(selected))}`;
      // Reserve the first attempt before sending it. A timeout is not permission to try again.
      if (!input.final) {
        await save(path.join(dir, "custody-attempt.json"), { disposition: selected, requestId });
      }
      return await box.destroy({ ...selected, peonId: id, requestId });
    },
    inspect: box.run.inspect,
    listReplica: replica.entries,
    print: step,
    printReply: raw => { process.stdout.write(raw.endsWith("\n") ? raw : `${raw}\n`); },
    prove: async (id, archive) => await proveArchives({ archive, peonId: id, primaryRoot: absolute("CANARY_ARCHIVE_PRIMARY"), replicaRoot: replica.root }),
  });
  if (input.final && result.kind === "replica-pending") {
    process.exitCode = 1;
  }
};

try {
  const command = parseCommand(process.argv.slice(2));
  await (command.action === "run" ? run(command.pin) : custody(command));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
