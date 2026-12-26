import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { FROZEN_DOC } from "../src/compile.ts";
import { frozenOf } from "../src/run-report.ts";
import { recordedHost, HostFailure } from "../extensions/pi/host.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import { liveEnv } from "../extensions/pi/live-host.ts";
import { DESK, catalog, fakeHost, memoryFiles, mischiefRunId, run, toolsWith } from "./support.ts";

const started = async () => {
  const fake = fakeHost();
  await run(toolsWith(fake.host).peon_run({ brief: "Wrong brief", runId: "one", workType: "scan" }));
  return { fake, id: mischiefRunId(DESK, "one") };
};

describe("peon_abort", () => {
  it("stops a waiting run, records the reason, preserves docs and is idempotent", async () => {
    const { fake, id } = await started();
    fake.patch(id, { status: "waiting-for-provider" });
    const tools = toolsWith(fake.host);
    const out = await run(tools.peon_abort({ reason: "Wrong brief", runId: "one" }));
    expect(out.isError).toBe(false);
    expect(out.text).toContain("stopped");
    expect(fake.calls.abort).toEqual([{ reason: "Wrong brief", runId: id, supersededBy: undefined }]);
    expect(fake.runs.get(id)?.report.docs).toBeDefined();
    const again = await run(tools.peon_abort({ runId: "one" }));
    expect(again.text).toContain("already ended · aborted");
    expect(fake.calls.abort).toHaveLength(1);
  });

  it.each(["done", "failed", "aborted", "amendment-refused"] as const)("does not send for final status %s", async (status) => {
    const { fake, id } = await started();
    fake.patch(id, { status });
    const out = await run(toolsWith(fake.host).peon_abort({ runId: "one" }));
    expect(out.isError).toBe(false);
    expect(out.text).toContain(`already ended · ${status}`);
    expect(fake.calls.abort).toEqual([]);
  });

  it.each(["running", "aborted", "done", "check-fails"] as const)("reconciles a failed abort with %s", async (next) => {
    const { fake, id } = await started();
    let asked = false;
    const tools = toolsWith({ ...fake.host,
      abort: () => Effect.suspend(() => {
        asked = true;
        if (next !== "check-fails") {fake.patch(id, { status: next });}
        return Effect.fail(new HostFailure({ message: "lost response", timedOut: true }));
      }),
      inspect: (key) => Effect.suspend(() => asked && next === "check-fails" ? Effect.fail(new HostFailure({ message: "cannot check" })) : fake.host.inspect(key)),
    });
    const out = await run(tools.peon_abort({ runId: "one" }));
    if (next === "running" || next === "check-fails") {
      expect(out).toMatchObject({ data: { tag: "AbortUnconfirmed" }, isError: true });
      expect(out.text).toContain("model call");
      expect(out.text).toContain("peon_status");
    } else {
      expect(out.isError).toBe(false);
      expect(out.text).toContain(next === "aborted" ? "stopped" : "already ended · done");
    }
  });

  it.each([{}, { runId: "one", swarmId: "s" }, { runId: "one", running: false }])("refuses invalid arguments %j", async (args) => {
    const fake = fakeHost();
    expect(await run(toolsWith(fake.host).peon_abort(args))).toMatchObject({ data: { tag: "ParamsRefused" }, isError: true });
    expect(fake.calls.inspect).toEqual([]);
    expect(fake.calls.abort).toEqual([]);
  });

  it("refuses an unknown run without sending", async () => {
    const fake = fakeHost();
    expect(await run(toolsWith(fake.host).peon_abort({ runId: "missing" }))).toMatchObject({ data: { tag: "UnknownRun" }, isError: true });
    expect(fake.calls.abort).toEqual([]);
  });

  it("cuts reasons and supplies a fixed default, including for resumable halts", async () => {
    const { fake, id } = await started();
    const tools = toolsWith(fake.host);
    await run(tools.peon_abort({ reason: "x".repeat(250), runId: "one" }));
    expect(fake.calls.abort[0]?.reason).toBe("x".repeat(200));
    await run(Effect.gen(function* abortHalts() {
      for (const status of ["stuck", "envelope-exceeded", "paused", "waiting-for-reply", "waiting-for-joel"] as const) {
        fake.patch(id, { status });
        expect(yield* tools.peon_abort({ runId: "one" })).toMatchObject({ isError: false });
      }
    }));
    expect(new Set(fake.calls.abort.slice(1).map(({ reason }) => reason))).toEqual(new Set(["Stopped at the caller's request."]));
  });

  it.each(["running", "done"] as const)("rechecks a non-aborted response (%s) rather than trusting it as stopped", async (status) => {
    const { fake } = await started();
    const tools = toolsWith({ ...fake.host, abort: (id) => fake.host.inspect(id).pipe(Effect.map((report) => ({ ...report, status }))) });
    const out = await run(tools.peon_abort({ runId: "one" }));
    expect(out).toMatchObject({ data: { tag: "AbortUnconfirmed" }, isError: true });
    // Submit lookup, first look, abort fixture lookup, second look.
    expect(fake.calls.inspect).toHaveLength(4);
  });

  it("accepts owned workflow leaf IDs and refuses another desk's leaf", async () => {
    const { fake, id } = await started();
    const report = await run(recordedHost(fake.host).inspect(id).pipe(Effect.orDie));
    const stored = fake.runs.get(id);
    if (stored === undefined) {throw new Error("missing fixture");}
    const leaf = `peon-${"a".repeat(40)}-a1`;
    fake.runs.set(leaf, { ...stored, report: { ...report, runId: leaf } });
    const tools = toolsWith(fake.host);
    expect(await run(tools.peon_abort({ runId: leaf }))).toMatchObject({ isError: false });
    expect(fake.calls.abort[0]?.runId).toBe(leaf);
    const frozen = frozenOf(report);
    if (frozen === null) {throw new Error("missing frozen record");}
    fake.patch(leaf, { docs: { ...report.docs, [FROZEN_DOC]: { ...frozen, desk: "other/desk" } }, status: "running" });
    expect(await run(tools.peon_abort({ runId: leaf }))).toMatchObject({ data: { tag: "UnknownRun" }, isError: true });
    expect(fake.calls.abort).toHaveLength(1);
  });

  it("refuses a planned pause before checking or aborting a run or swarm", async () => {
    const { files, store } = memoryFiles();
    store.set("/work/.peons/swarms/s.json", JSON.stringify({ runIds: ["one"], schema: "peons.swarm.v1", swarmId: "s" }));
    const pause = liveEnv({}, "peon_abort", { paused: "maintenance" });
    if (!("tag" in pause)) {throw new Error("no pause");}
    const tools = makeTools({ catalog, cwd: "/work", desk: Effect.succeed(DESK), files, host: Effect.fail(pause) });
    const outcomes = await Promise.all([{ runId: "one" }, { swarmId: "s" }].map(async (args) => await run(tools.peon_abort(args))));
    for (const out of outcomes) {expect(out).toMatchObject({ data: { tag: "MischiefPaused" }, isError: true });}
  });

  it.each([false, true])("counts mixed swarms with running=%s", async (running) => {
    const fake = fakeHost();
    const { files } = memoryFiles();
    const tools = toolsWith(fake.host, files);
    await run(tools.peon_swarm({ briefs: ["a", "b", "c", "d"], swarmId: "s", workType: "scan" }));
    fake.patch(mischiefRunId(DESK, "s-0"), { status: "waiting-for-provider" });
    fake.patch(mischiefRunId(DESK, "s-2"), { status: "done" });
    fake.runs.delete(mischiefRunId(DESK, "s-3"));
    const out = await run(tools.peon_abort({ swarmId: "s", ...(running ? { running } : {}) }));
    expect(out).toMatchObject({ data: { counts: { alreadyEnded: 1, couldNotCheck: 0, leftRunning: running ? 0 : 1, neverSubmitted: 1, notConfirmed: 0, stopped: running ? 2 : 1 } }, isError: false });
    expect(fake.calls.abort.map(({ runId }) => runId)).toEqual((running ? ["s-0", "s-1"] : ["s-0"]).map((id) => mischiefRunId(DESK, id)));
    if (!running) {expect(out.text).toContain("running: true");}
  });

  it("isolates swarm failures, bounds concurrent work at four and limits uncertain IDs to 20", async () => {
    const fake = fakeHost();
    const { files } = memoryFiles();
    await run(toolsWith(fake.host, files).peon_swarm({ briefs: Array.from({ length: 28 }, (_, i) => `brief ${i}`), swarmId: "wide", workType: "scan" }));
    const failedCheck = mischiefRunId(DESK, "wide-0");
    const stopped = mischiefRunId(DESK, "wide-27");
    let active = 0;
    let peak = 0;
    const attempts: string[] = [];
    const tools = toolsWith({ ...fake.host,
      abort: (id, supersededBy, reason) => Effect.gen(function* delayedAbort() {
        attempts.push(id);
        active += 1;
        peak = Math.max(peak, active);
        yield* Effect.sleep("1 millis");
        active -= 1;
        if (id === stopped) {return yield* fake.host.abort(id, supersededBy, reason);}
        return yield* new HostFailure({ message: "abort failed" });
      }),
      inspect: (id) => id === failedCheck ? Effect.fail(new HostFailure({ message: "cannot inspect" })) : fake.host.inspect(id),
    }, files);
    const out = await run(tools.peon_abort({ running: true, swarmId: "wide" }));
    expect(out).toMatchObject({ data: { counts: { alreadyEnded: 0, couldNotCheck: 1, leftRunning: 0, neverSubmitted: 0, notConfirmed: 26, stopped: 1 } }, isError: true });
    expect(attempts).toHaveLength(27);
    expect(fake.calls.abort.map(({ runId }) => runId)).toEqual([stopped]);
    expect(peak).toBe(4);
    expect(out.text.split("\n").filter((line) => /^wide-\d/u.test(line))).toHaveLength(20);
    expect(out.text).toContain("7 more");
  });

  it.each(["", "   ", "\t\n  "])("uses the default for blank reason %j", async (reason) => {
    const { fake } = await started();
    await run(toolsWith(fake.host).peon_abort({ reason, runId: "one" }));
    expect(fake.calls.abort[0]?.reason).toBe("Stopped at the caller's request.");
  });

  it.each(["HostFailure: the worker refused the call (HTTP 403)", "HostFailure: the request did not reach the worker"])("preserves a failed abort reason: %s", async (message) => {
    const { fake } = await started();
    const tools = toolsWith({ ...fake.host, abort: () => Effect.fail(new HostFailure({ message: `${message}\nFix: private detail` })) });
    const out = await run(tools.peon_abort({ runId: "one" }));
    expect(out).toMatchObject({ data: { tag: "AbortUnconfirmed" }, isError: true });
    expect(out.text).toContain(`Stop request failed: ${message}`);
    expect(out.text).not.toContain("stop was asked for");
    expect(out.text).not.toContain("model call");
    expect(out.text).not.toContain("private detail");
  });

  it("cuts a failure's first line at 200 characters and keeps recheck failures", async () => {
    const { fake } = await started();
    let sent = false;
    const tools = toolsWith({ ...fake.host,
      abort: () => Effect.suspend(() => { sent = true; return Effect.fail(new HostFailure({ message: `${"x".repeat(220)}\nsecret` })); }),
      inspect: (id) => Effect.suspend(() => sent ? Effect.fail(new HostFailure({ message: "recheck refused (HTTP 403)\nsecret" })) : fake.host.inspect(id)),
    });
    const out = await run(tools.peon_abort({ runId: "one" }));
    expect(out.text).toContain(`Stop request failed: ${"x".repeat(200)}`);
    expect(out.text).not.toContain("x".repeat(201));
    expect(out.text).toContain("Recheck failed: recheck refused (HTTP 403)");
    expect(out.text).not.toContain("secret");
  });

  it("counts different swarm abort and check reasons without implying a request succeeded", async () => {
    const fake = fakeHost();
    const { files } = memoryFiles();
    await run(toolsWith(fake.host, files).peon_swarm({ briefs: ["a", "b", "c", "d", "e"], swarmId: "reasons", workType: "scan" }));
    const denied = "HostFailure: the worker refused the call (HTTP 403)";
    const offline = "HostFailure: the request did not reach the worker";
    const tools = toolsWith({ ...fake.host,
      abort: (id) => Effect.fail(new HostFailure({ message: `${id === mischiefRunId(DESK, "reasons-2") ? offline : denied}\nFix: secret` })),
      inspect: (id) => id === mischiefRunId(DESK, "reasons-4") ? Effect.fail(new HostFailure({ message: `${offline}\nFix: secret` })) : fake.host.inspect(id),
    }, files);
    const out = await run(tools.peon_abort({ running: true, swarmId: "reasons" }));
    expect(out).toMatchObject({ data: { counts: { couldNotCheck: 1, notConfirmed: 4 }, results: [
      { kind: "notConfirmed", reason: `Stop request failed: ${denied}` },
      { kind: "notConfirmed", reason: `Stop request failed: ${denied}` },
      { kind: "notConfirmed", reason: `Stop request failed: ${offline}` },
      { kind: "notConfirmed", reason: `Stop request failed: ${denied}` },
      { kind: "couldNotCheck", reason: `Could not check: ${offline}` },
    ] }, isError: true });
    expect(out.text).toContain(`3 × Stop request failed: ${denied}`);
    expect(out.text).toContain(`1 × Stop request failed: ${offline}`);
    expect(out.text).toContain(`1 × Could not check: ${offline}`);
    expect(out.text.indexOf("3 ×")).toBeGreaterThan(out.text.indexOf("reasons-4 · could not check"));
    expect(out.text).not.toContain("model call");
    expect(out.text).not.toContain("stop was asked for");
    expect(out.text).not.toContain("secret");
  });

  it("caps reason summaries at three without losing result reasons or a timeout warning", async () => {
    const fake = fakeHost();
    const { files } = memoryFiles();
    await run(toolsWith(fake.host, files).peon_swarm({ briefs: ["a", "b", "c", "d", "e"], swarmId: "many", workType: "scan" }));
    const timedOut = mischiefRunId(DESK, "many-4");
    const tools = toolsWith({ ...fake.host, abort: (id) => Effect.fail(new HostFailure({ message: `failure ${id}`, timedOut: id === timedOut })) }, files);
    const out = await run(tools.peon_abort({ running: true, swarmId: "many" }));
    expect(out.text.split("\n").filter((line) => line.startsWith("1 × "))).toHaveLength(3);
    expect(out.text).toContain("model call");
    expect(out.data).toMatchObject({ results: [
      { reason: `Stop request failed: failure ${mischiefRunId(DESK, "many-0")}` },
      { reason: `Stop request failed: failure ${mischiefRunId(DESK, "many-1")}` },
      { reason: `Stop request failed: failure ${mischiefRunId(DESK, "many-2")}` },
      { reason: `Stop request failed: failure ${mischiefRunId(DESK, "many-3")}` },
      { reason: `Abort not confirmed: failure ${timedOut}` },
    ] });
  });

  it.each([true, false])("keeps the model-call warning for a swarm timeout or nonfinal reply (timeout=%s)", async (timedOut) => {
    const { fake, id } = await started();
    const { files, store } = memoryFiles();
    store.set("/work/.peons/swarms/one.json", JSON.stringify({ runIds: ["one"], schema: "peons.swarm.v1", swarmId: "one" }));
    const tools = toolsWith({ ...fake.host, abort: () => timedOut ? Effect.fail(new HostFailure({ message: "deadline", timedOut })) : fake.host.inspect(id) }, files);
    const out = await run(tools.peon_abort({ running: true, swarmId: "one" }));
    expect(out).toMatchObject({ data: { counts: { notConfirmed: 1 } }, isError: true });
    expect(out.text).toContain("model call");
    expect(out.text).toContain("stop was asked for");
  });

  it("refuses missing and unreadable swarm records", async () => {
    const { files, store } = memoryFiles();
    const tools = toolsWith(fakeHost().host, files);
    expect(await run(tools.peon_abort({ swarmId: "unknown" }))).toMatchObject({ data: { tag: "UnknownSwarm" }, isError: true });
    store.set("/work/.peons/swarms/unknown.json", "not json");
    expect(await run(tools.peon_abort({ swarmId: "unknown" }))).toMatchObject({ data: { tag: "UnknownSwarm" }, isError: true });
  });
});
