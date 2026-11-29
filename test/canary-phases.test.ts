import { execFileSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { custodyPhase, defaultPin, parseCommand, runPhase } from "../scripts/canary/phases.ts";
import { destroyReply } from "../scripts/canary/protocol.ts";
import type { RunBox } from "../scripts/canary/protocol.ts";
import type { ArchiveProof } from "../scripts/canary/receipt.ts";

const peonId = `canary-e-${"1".repeat(24)}`;
const customPin = "2".repeat(40);
const output = "fake coding report";
const info = { peonId, state: "idle" } as const;
const archive = `20261122T200000Z-mischief-peon-box-${peonId}`;
const receipt = { id: `${peonId}/${archive}`, location: "/primary/RECEIPT.json", mirror: "/replica/RECEIPT.json", sha256: "3".repeat(64) };
const inventory = [{ bytes: 17, file: "session.jsonl", sha256: "4".repeat(64) }];
const copy = { bytes: 17, files: 1, inventory, manifestJsonSha256: "6".repeat(64), manifestSha256: receipt.sha256, receiptSha256: "5".repeat(64) };
const proof: ArchiveProof = { primary: { ...copy, root: "/primary" }, receipt, replica: { ...copy, root: "/replica" }, replicaSha256sum: "pass" };

const runPorts = (pin: string) => {
  const inspect = vi.fn<RunBox["inspect"]>().mockResolvedValue(info);
  const report = vi.fn<RunBox["report"]>();
  const base = { ...info, fault: null, resolvedTemplate: { model: "opus", tools: "all", workspace: { repo: "joelhooks/peons", sha: pin } } } as const;
  report.mockResolvedValueOnce({ ...base, lastTurn: null });
  report.mockResolvedValue({ ...base, lastTurn: { exit: 0, model: "claude-bridge/claude-opus-5-5", output, toolCalls: ["bash"] } });
  return {
    box: { destroy: vi.fn(), inspect, report },
    checkPin: vi.fn(),
    print: vi.fn<Parameters<typeof runPhase>[1]["print"]>(),
    record: vi.fn().mockResolvedValue({ bundleSha: "bundle-sha", packetId: "packet-id" }),
  };
};

const custodyPorts = (input: { raw: string; status: number; entries: string[] }) => ({
  destroy: vi.fn<Parameters<typeof custodyPhase>[1]["destroy"]>()
    .mockResolvedValue(destroyReply(input, peonId)),
  inspect: vi.fn<RunBox["inspect"]>().mockResolvedValue(info),
  listReplica: vi.fn<() => Promise<string[]>>().mockResolvedValue(input.entries),
  print: vi.fn(),
  printReply: vi.fn(),
  prove: vi.fn<() => Promise<ArchiveProof>>().mockResolvedValue(proof),
});

const pending = '{"_tag":"PeonRefused", "code":"ReplicaPending", "reason":"replica not yet verified"}';
const destroyed = JSON.stringify({ exportReceipt: { ...receipt, replicaState: "verified" }, peonId, state: "destroyed" }, null, 2);
const nonFinal = { action: "custody", disposition: { discardWorkspace: true }, final: false, peonId } as const;

describe("canary run phase", () => {
  it("chooses exactly the fixed default pin or an explicit full SHA", () => {
    expect(parseCommand(["run"])).toEqual({ action: "run", pin: defaultPin });
    expect(parseCommand(["run", "--pin", customPin])).toEqual({ action: "run", pin: customPin });
    expect(() => parseCommand(["run", "--pin", "568e886"])).toThrow();
  });

  it("checks the selected pin, spawns once, inspects and records without invoking destroy", async () => {
    const ports = runPorts(customPin);
    await runPhase({ brief: "task", peonId, pin: customPin }, ports);
    expect(ports.checkPin).toHaveBeenCalledExactlyOnceWith(customPin);
    expect(ports.checkPin).toHaveBeenCalledBefore(ports.box.report);
    expect(ports.box.report.mock.calls.map(([name]) => name)).toEqual(["spawnPeon", "promptPeon"]);
    expect(ports.box.report).toHaveBeenNthCalledWith(1, "spawnPeon", { overrides: { model: "opus", workspace: { repo: "joelhooks/peons", sha: customPin } }, peonId, template: { name: "full", version: 1 } });
    expect(ports.box.inspect).toHaveBeenCalledExactlyOnceWith(peonId);
    expect(ports.print).toHaveBeenCalledWith("inspect", { custody: "not-reported", ...info });
    expect(ports.record).toHaveBeenCalledExactlyOnceWith(customPin, output);
    expect(ports.print).toHaveBeenCalledWith("run_complete", { bundleSha: "bundle-sha", packetId: "packet-id", peonId });
    expect(ports.box.destroy).not.toHaveBeenCalled();
  });

  it("runs the default pin in order and reports observed custody without destroy", async () => {
    const command = parseCommand(["run"]);
    if (command.action !== "run") {
      throw new Error("Expected a run command");
    }
    const ports = runPorts(command.pin);
    ports.box.inspect.mockResolvedValue({ ...info, exportReceipt: { ...receipt, replicaState: "verified" } });
    await runPhase({ brief: "task", peonId, pin: command.pin }, ports);
    const actions = [
      ...ports.checkPin.mock.invocationCallOrder.map(order => ({ name: "pin", order })),
      ...ports.box.report.mock.invocationCallOrder.map((order, index) => ({ name: ports.box.report.mock.calls[index]?.[0], order })),
      ...ports.box.inspect.mock.invocationCallOrder.map(order => ({ name: "inspectPeon", order })),
      ...ports.record.mock.invocationCallOrder.map(order => ({ name: "record", order })),
      ...ports.print.mock.invocationCallOrder.map((order, index) => ({ name: ports.print.mock.calls[index]?.[0], order })),
    ];
    expect(actions.toSorted((a, b) => a.order - b.order).map(action => action.name)).toEqual(["pin", "spawnPeon", "spawn", "promptPeon", "inspectPeon", "inspect", "record", "run_complete"]);
    expect(ports.checkPin).toHaveBeenCalledExactlyOnceWith(defaultPin);
    expect(ports.print).toHaveBeenCalledWith("inspect", { custody: "verified", ...info });
    expect(ports.box.destroy).not.toHaveBeenCalled();
  });

  it.each(["prompt", "inspect", "record"] as const)("stops at a %s failure without a completion receipt or destroy", async failure => {
    const ports = runPorts(defaultPin);
    const error = new Error(`${failure} failed`);
    if (failure === "prompt") {
      // The first call still receives the queued spawn response.
      ports.box.report.mockRejectedValue(error);
    } else if (failure === "inspect") {
      ports.box.inspect.mockRejectedValueOnce(error);
    } else {
      ports.record.mockRejectedValueOnce(error);
    }
    await expect(runPhase({ brief: "task", peonId, pin: defaultPin }, ports)).rejects.toThrow(error);
    expect(ports.box.report.mock.calls.map(([method]) => method)).toEqual(["spawnPeon", "promptPeon"]);
    expect(ports.box.inspect).toHaveBeenCalledTimes(failure === "prompt" ? 0 : 1);
    expect(ports.record).toHaveBeenCalledTimes(failure === "record" ? 1 : 0);
    expect(ports.print.mock.calls.map(([event]) => event)).toEqual(failure === "record" ? ["spawn", "inspect"] : ["spawn"]);
    expect(ports.box.destroy).not.toHaveBeenCalled();
  });

  it("imports the CLI without running it", () => {
    const stdout = execFileSync(process.execPath, ["--input-type=module", "--eval", "await import('./scripts/canary/run.ts'); console.log('import ok')"], { encoding: "utf-8", timeout: 10_000 });
    expect(stdout).toBe("import ok\n");
  });

  it("stops before spawn on a failed mirror check and never retries a refused spawn", async () => {
    const ports = runPorts(defaultPin);
    ports.checkPin.mockImplementationOnce(() => { throw new Error("pin not reachable"); });
    const input = { brief: "task", peonId, pin: defaultPin };
    await expect(runPhase(input, ports)).rejects.toThrow("pin not reachable");
    expect(ports.box.report).not.toHaveBeenCalled();
    ports.box.report.mockReset().mockRejectedValue(new Error("spawn refused"));
    await expect(runPhase(input, ports)).rejects.toThrow("spawn refused");
    expect(ports.box.report).toHaveBeenCalledTimes(1);
    expect(ports.record).not.toHaveBeenCalled();
  });
});

describe("canary custody phase", () => {
  it("parses exactly one explicit workspace disposition", () => {
    expect(parseCommand(["custody", peonId, "--discard-workspace"])).toEqual(nonFinal);
    expect(parseCommand(["custody", peonId, "--final", "--landed-head", customPin])).toEqual({ ...nonFinal, disposition: { landedHead: customPin }, final: true });
    expect(() => parseCommand(["custody", peonId, "--discard-workspace", "--landed-head", customPin])).toThrow();
  });

  it.each([{ entries: [], verified: false }, { entries: [archive], verified: true }])("dry-run custody is read-only with replica entries $entries", async ({ entries, verified }) => {
    const ports = custodyPorts({ entries, raw: destroyed, status: 200 });
    if (verified) {
      ports.inspect.mockResolvedValue({ ...info, exportReceipt: { ...receipt, replicaState: "verified" } });
    }
    await expect(custodyPhase(nonFinal, ports)).resolves.toEqual({ kind: "read-only" });
    expect(ports.print).toHaveBeenCalledWith("custody_guard", { custody: verified ? "verified" : "not-reported", final: false, ...info, replicaEntries: entries });
    expect(ports.print).toHaveBeenCalledWith("custody_read_only", { peonId });
    expect(ports.destroy).not.toHaveBeenCalled();
    expect(ports.printReply).not.toHaveBeenCalled();
    expect(ports.prove).not.toHaveBeenCalled();
  });

  it("prints a worker 422 verbatim after one proved final attempt without retrying", async () => {
    const ports = custodyPorts({ entries: [archive], raw: pending, status: 422 });
    await expect(custodyPhase({ ...nonFinal, final: true }, ports)).resolves.toMatchObject({ kind: "replica-pending" });
    expect(ports.prove).toHaveBeenCalledBefore(ports.destroy);
    expect(ports.destroy).toHaveBeenCalledExactlyOnceWith(peonId, nonFinal.disposition);
    expect(ports.print).toHaveBeenCalledWith("destroyPeon", { peonId, status: 422 });
    expect(ports.printReply).toHaveBeenCalledExactlyOnceWith(pending);
  });

  it("prints Hoover's proof before one final call and prints the exact 200 receipt", async () => {
    const ports = custodyPorts({ entries: [archive], raw: destroyed, status: 200 });
    await expect(custodyPhase({ ...nonFinal, final: true }, ports)).resolves.toMatchObject({ kind: "destroyed" });
    expect(ports.prove).toHaveBeenCalledExactlyOnceWith(peonId, archive);
    expect(ports.print.mock.calls[1]).toEqual(["hoover_receipt", proof]);
    expect(ports.prove).toHaveBeenCalledBefore(ports.destroy);
    expect(ports.destroy).toHaveBeenCalledExactlyOnceWith(peonId, nonFinal.disposition);
    expect(ports.print).toHaveBeenCalledWith("destroyPeon", { peonId, status: 200 });
    expect(ports.printReply).toHaveBeenCalledExactlyOnceWith(destroyed);
  });

  it("never calls destroy if the final archive is missing or proof fails", async () => {
    const ports = custodyPorts({ entries: [], raw: pending, status: 422 });
    await expect(custodyPhase({ ...nonFinal, final: true }, ports)).rejects.toThrow("exactly one");
    ports.listReplica.mockResolvedValue([archive]);
    ports.prove.mockRejectedValue(new Error("replica checksum refused"));
    await expect(custodyPhase({ ...nonFinal, final: true }, ports)).rejects.toThrow("replica checksum refused");
    expect(ports.destroy).not.toHaveBeenCalled();
  });
});
