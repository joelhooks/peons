import { Effect, Result, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";

import { MischiefSubmission, parseJson } from "../src/compile.ts";
import { observersFor, reportingHost } from "../extensions/pi/fleet-issue.ts";
import type { Issue, Reporter } from "../extensions/pi/fleet-issue.ts";
import { HostFailure } from "../extensions/pi/host.ts";
import { liveRunHost, liveWatchHost } from "../extensions/pi/live-host.ts";
import { fakeHost, memoryFiles, run, toolsWith } from "./support.ts";

const options = async (fetch: typeof globalThis.fetch) => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return { audience: "aud", endpoint: "http://m.example/", fetch, signer: Effect.succeed({ did: "did:web:desk.example", key: pair.privateKey }) };
};

const failureOf = async (effect: Effect.Effect<unknown, unknown>) => {
  const result = await run(effect.pipe(Effect.result));
  if (Result.isSuccess(result) || !(result.failure instanceof HostFailure)) {throw new Error("expected HostFailure");}
  return result.failure;
};

describe("capability timeouts", () => {
  it("distinguishes a 15-second timeout from a failed connection, and gives read versus mutation advice", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("time limit", "TimeoutError")));
    try {
      const opts = await options(async (_input, init) => { init?.signal?.throwIfAborted(); return await Promise.resolve(Response.json({})); });
      const host = liveRunHost(opts);
      const readFailures = await Promise.all([host.inspect("one"), host.read("one")].map(failureOf));
      for (const failure of readFailures) {
        expect(failure.timedOut).toBe(true);
        expect(failure.message).toContain("didn't answer within 15 seconds");
        expect(failure.message).toContain("may or may not have been carried out");
        expect(failure.message).toContain("repeat the same call with the same run or swarm ID");
        expect(failure.message).not.toContain("did not reach");
      }
      const mutationFailures = await Promise.all([host.abort("one", undefined, "wrong brief"), host.answer("one", "yes"), host.deliver({ body: "yes", replyTo: "message", runId: "one" })].map(failureOf));
      for (const failure of mutationFailures) {
        expect(failure.message).toContain("check first with peon_status");
      }
      const fake = fakeHost();
      await run(toolsWith(fake.host).peon_run({ brief: "fixture", runId: "one", workType: "scan" }));
      const [stored] = [...fake.runs.values()];
      if (stored === undefined) {throw new Error("missing plan");}
      const plan = Schema.decodeUnknownSync(MischiefSubmission)(parseJson(stored.body));
      const submitFailure = await failureOf(host.submit("one", plan, {}));
      expect(submitFailure.message).toContain("repeat the same call with the same run or swarm ID");
      expect(submitFailure.message).not.toContain("check first");
      const watch = liveWatchHost(opts);
      const watchFailures = await Promise.all([
        watch.arm({ condition: { expect: { status: 200 }, type: "http", url: "https://example.com/" }, intervalSeconds: 60, kind: "once", label: "fixture", message: { body: "ready", summary: "ready" }, notify: { cc: [], to: ["test/desk"] }, requestId: "r", timeoutSeconds: 60 }),
        watch.inspect({ watchId: "w" }), watch.list({}), watch.cancel({ requestId: "r", watchId: "w" }), watch.complete({ requestId: "r", watchId: "w" }),
      ].map(failureOf));
      for (const failure of watchFailures) {
        expect(failure.message).toContain("repeat the same call with the same requestId if supplied");
        expect(failure.message).not.toContain("check first");
      }
      const refused = liveRunHost(await options(async () => await Promise.reject(new TypeError("connection refused"))));
      timeout.mockRestore();
      const failure = await failureOf(refused.abort("one", undefined, "wrong"));
      expect(failure.timedOut).not.toBe(true);
      expect(failure.message).toContain("the request did not reach the worker");
      expect(failure.message).toContain("check MISCHIEF_HOST and the tailnet connection");
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([403, "offline"] as const)("keeps live abort failure details (%s) in single and swarm answers", async (response) => {
    const live = liveRunHost(await options(async () => response === 403 ? await Promise.resolve(Response.json({ error: "NotGranted" }, { status: 403 })) : await Promise.reject(new TypeError("connection refused"))));
    const fake = fakeHost();
    const { files } = memoryFiles();
    const tools = toolsWith({ ...fake.host, abort: live.abort }, files);
    await run(tools.peon_swarm({ briefs: ["a", "b"], swarmId: "failed", workType: "scan" }));
    const outputs = await Promise.all([{ runId: "failed-0" }, { running: true, swarmId: "failed" }].map(async (args) => await run(tools.peon_abort(args))));
    for (const out of outputs) {
      expect(out.isError).toBe(true);
      expect(out.text).toContain("Stop request failed:");
      expect(out.text).toContain(response === 403 ? "HTTP 403" : "did not reach the worker");
      expect(out.text).not.toContain("stop was asked for");
      expect(out.text).not.toContain("model call");
    }
    expect(outputs[1]?.text).toContain("2 × Stop request failed:");
  });

  it("files no issue for an abort timeout, but files other abort failures and inspect timeouts", async () => {
    const issues: Issue[] = [];
    const reporter: Reporter = { file: (issue) => { issues.push(issue); }, reset: () => {}, settled: async () => {} };
    const fake = fakeHost();
    let timedOut = true;
    const fail = () => Effect.fail(new HostFailure({ message: "HostFailure: called Mischief; worker did not answer", timedOut }));
    const host = reportingHost({ ...fake.host, abort: fail, inspect: fail, read: fail }, observersFor(reporter, "peon_abort"));
    await failureOf(host.abort("one", undefined, "wrong"));
    expect(issues).toHaveLength(0);
    timedOut = false;
    await failureOf(host.abort("one", undefined, "wrong"));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.thing).toBe("Mischief abortRun");
    timedOut = true;
    await failureOf(host.inspect("one"));
    expect(issues).toHaveLength(2);
    expect(issues[1]?.thing).toBe("Mischief inspectRun");
    await failureOf(host.read("one"));
    expect(issues).toHaveLength(3);
    expect(issues[2]?.thing).toBe("Mischief readRun");
  });
});
