import { Schema } from "effect";

import { PeonId, Sha, Workspace } from "./protocol.ts";
import type { DestroyReply, Disposition, RunBox } from "./protocol.ts";
import type { ArchiveProof } from "./receipt.ts";

export const resultRef = "refs/heads/canary-e-result";
export const changedPath = "test/peon-swarm.test.ts";
export const gate = ["pnpm lint", "pnpm typecheck", "pnpm test"];
export const defaultPin = "568e8867ce7cddd79456ad0ce213de8c6c1315b7";
export type Command =
  | { action: "run"; pin: string }
  | { action: "custody"; peonId: string; final: boolean; disposition: Disposition };

const usage = "Usage: node scripts/canary/run.ts run [--pin <sha>] | custody <peonId> [--final] (--landed-head <sha> | --discard-workspace)";

export const parseCommand = (args: readonly string[]): Command => {
  const [action, first, ...rest] = args;
  if (action === "run") {
    if (first === undefined) {
      return { action, pin: defaultPin };
    }
    if (first === "--pin" && rest.length === 1 && rest[0] !== undefined) {
      return { action, pin: Schema.decodeSync(Sha)(rest[0]) };
    }
  }
  if (action === "custody" && first !== undefined) {
    const peonId = Schema.decodeSync(PeonId)(first);
    const final = rest.includes("--final");
    const [flag, head, extra] = rest.filter(item => item !== "--final");
    if (rest.length - Number(final) === 1 && flag === "--discard-workspace") {
      return { action, disposition: { discardWorkspace: true }, final, peonId };
    }
    if (rest.length - Number(final) === 2 && flag === "--landed-head" && head !== undefined && extra === undefined) {
      return { action, disposition: { landedHead: Schema.decodeSync(Sha)(head) }, final, peonId };
    }
  }
  throw new Error(usage);
};

type Log = (event: string, fields: object) => void;
const hasPending = (pending: object | null | undefined) => pending !== null && pending !== undefined;

const taskText = (brief: string, base: string) => `${brief.trim()}

Canary transport contract:
- Verify the checkout starts at ${base} before editing. Work only on ${changedPath}.
- Run ${gate.join(", ")} in the box. Record each real outcome and short evidence; include the result of the planted swarm test and whether schemaSyncInEffect is gone. A failed, missing or skipped check is not a pass.
- Make one commit on branch canary-e-result, directly on that base. Leave the working tree clean; no push.
- Make a git bundle outside the checkout: git bundle create <scratch-file> ${resultRef} ^${base}. Use base64 without line wraps. Return exactly one JSON object, with no preamble: {"base":"...","head":"...","summary":"...","checks":[{"name":"pnpm lint","outcome":"pass","detail":"..."},{"name":"pnpm typecheck","outcome":"pass","detail":"..."},{"name":"pnpm test","outcome":"pass","detail":"..."}],"bundleBase64":"..."}. Return the actual bundle bytes, not a filename or illustrative value. Do not disclose transcripts, environment, or credentials.
`;

const codeInBox = async (input: { base: string; box: RunBox; brief: string; peonId: string; print: Log }) => {
  const { base, box, brief, peonId, print } = input;
  const workspace = Schema.decodeSync(Workspace)({ repo: "joelhooks/peons", sha: base });
  const spawn = await box.report("spawnPeon", { overrides: { model: "opus", workspace }, peonId, template: { name: "full", version: 1 } });
  if (spawn.peonId !== peonId || spawn.state !== "idle" || spawn.fault !== null || hasPending(spawn.pending) || spawn.resolvedTemplate.workspace.sha !== base) {
    throw new Error("Spawn did not yield the requested idle full-tools Opus box at the pinned SHA.");
  }
  print("spawn", { base, peonId });
  const turn = await box.report("promptPeon", { peonId, requestId: `${peonId}-coding`, text: taskText(brief, base) });
  if (turn.peonId !== peonId || turn.state !== "idle" || turn.fault !== null || hasPending(turn.pending) || turn.resolvedTemplate.workspace.sha !== base || turn.lastTurn?.exit !== 0 || turn.lastTurn.model !== "claude-bridge/claude-opus-5-5" || turn.lastTurn.toolCalls.length === 0) {
    throw new Error("Coding turn did not finish on the requested Opus box; inspect it before retrying.");
  }
  return turn.lastTurn.output.trim();
};

export const runPhase = async (input: { brief: string; peonId: string; pin: string }, ports: {
  checkPin: (pin: string) => void;
  box: RunBox;
  record: (base: string, output: string) => Promise<{ bundleSha: string; packetId: string }>;
  print: Log;
}) => {
  const { brief, peonId, pin } = input;
  ports.checkPin(pin);
  const output = await codeInBox({ base: pin, box: ports.box, brief, peonId, print: ports.print });
  const report = await ports.box.inspect(peonId);
  if (report.peonId !== peonId || !["idle", "suspended", "hibernated"].includes(report.state) || hasPending(report.pending)) {
    throw new Error("Unexpected box state after coding; inspect before recording the packet.");
  }
  ports.print("inspect", { custody: report.exportReceipt?.replicaState ?? "not-reported", peonId, state: report.state });
  const recorded = await ports.record(pin, output);
  ports.print("run_complete", { ...recorded, peonId });
  return recorded;
};

export const custodyPhase = async (input: Extract<Command, { action: "custody" }>, ports: {
  inspect: RunBox["inspect"];
  listReplica: (peonId: string) => Promise<readonly string[]>;
  prove: (peonId: string, archive: string) => Promise<ArchiveProof>;
  destroy: (peonId: string, disposition: Disposition) => Promise<DestroyReply>;
  print: Log;
  printReply: (raw: string) => void;
}) => {
  const { final, peonId } = input;
  const report = await ports.inspect(peonId);
  const entries = await ports.listReplica(peonId);
  ports.print("custody_guard", { custody: report.exportReceipt?.replicaState ?? "not-reported", final, peonId, replicaEntries: entries, state: report.state });
  if (report.peonId !== peonId || !["idle", "suspended", "hibernated"].includes(report.state) || hasPending(report.pending)) {
    throw new Error("Peon must be idle or sleeping with no pending action. No destroy was sent.");
  }
  const [archive] = entries;
  if (!final && (entries.length > 0 || report.exportReceipt?.replicaState === "verified")) {
    throw new Error("Replica evidence already exists; use --final only after Hoover's OK. No destroy was sent.");
  }
  const proof = final ? await proveFinal(ports, { archive, entries, peonId, report }) : undefined;
  const result = await ports.destroy(peonId, input.disposition);
  ports.print("destroyPeon", { peonId, status: result.status });
  ports.printReply(result.raw);
  if (result.kind === "destroyed" && (proof === undefined || result.receipt.id !== proof.receipt.id || result.receipt.sha256 !== proof.receipt.sha256)) {
    throw new Error("Destroy acknowledgement did not match preflight proof. Stop and inspect; do not retry.");
  }
  return result;
};

const proveFinal = async (ports: { prove: (peonId: string, archive: string) => Promise<ArchiveProof>; print: Log }, input: {
  archive: string | undefined;
  entries: readonly string[];
  peonId: string;
  report: Awaited<ReturnType<RunBox["inspect"]>>;
}) => {
  const { archive, entries, peonId, report } = input;
  if (entries.length !== 1 || archive === undefined) {
    throw new Error("Final destroy needs exactly one published replica export for this peon.");
  }
  const proof = await ports.prove(peonId, archive);
  if (report.exportReceipt !== undefined && (report.exportReceipt.id !== proof.receipt.id || report.exportReceipt.sha256 !== proof.receipt.sha256)) {
    throw new Error("Archive proof differs from the receipt reported by inspectPeon.");
  }
  ports.print("hoover_receipt", proof);
  return proof;
};
