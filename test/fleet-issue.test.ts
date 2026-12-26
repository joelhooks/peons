// The desk files what breaks in peon runs through fleet-issue. These tests run the real CLI runner
// (execCli) against a fake fleet-issue on PATH that records its argv; nothing reaches the real board
// and no Mischief is called. The fake host is the in-memory one from support.ts.
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { prompt } from "../src/compile.ts";
import { FENCE_SCAN_MAX, FRICTION_MAX, FRICTION_NOTE, JSON_SCAN_MAX, frictionOf, withFrictionNote } from "../src/friction.ts";
import { decodeVerdict } from "../src/run-report.ts";
import { defineWorkflow } from "../src/workflow.ts";
import { HostFailure, PlanRefused } from "../extensions/pi/host.ts";
import type { RunHostPort } from "../extensions/pi/host.ts";
import { LIMITS, SESSION_CAP, argvOf, execCli, makeReporter, observersFor, reportingHost } from "../extensions/pi/fleet-issue.ts";
import type { Observers, Reporter } from "../extensions/pi/fleet-issue.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import { DESK, catalog, fakeHost, memoryFiles, mischiefRunId, run, toolsWith } from "./support.ts";
import type { FakeHost } from "./support.ts";

const FAKE = `#!/bin/sh
if [ "$1" = "--help" ]; then printf '%s\\n' "$FAKE_HELP"; exit 0; fi
f="$FAKE_LOG/$$.call"
for a in "$@"; do printf '%s\\0' "$a" >> "$f"; done
exit "\${FAKE_EXIT:-0}"
`;

let dir = "";
let bin = "";
let calls = "";
beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), "peons-fleet-issue-"));
  bin = nodePath.join(dir, "bin");
  calls = nodePath.join(dir, "calls");
  await mkdir(bin);
  await mkdir(calls);
  await writeFile(nodePath.join(bin, "fleet-issue"), FAKE);
  await chmod(nodePath.join(bin, "fleet-issue"), 0o755);
});
afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

interface Setup { readonly exit?: number; readonly help?: string; readonly path?: string; readonly env?: NodeJS.ProcessEnv }

const reporterOf = (setup: Setup = {}) => {
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { FAKE_EXIT: String(setup.exit ?? 0), FAKE_HELP: setup.help ?? "fleet-issue report --thing --error [--as <name>]", FAKE_LOG: calls, PATH: setup.path ?? bin, RATKING_NAME: DESK, ...setup.env };
  const reporter = makeReporter({ env, exec: execCli, log: (line) => {logs.push(line);} });
  return { logs, reporter };
};

const recorded = async (): Promise<string[][]> => {
  const listed = await readdir(calls);
  const names = listed.toSorted();
  return await Promise.all(names.map(async (name) => {
    const text = await readFile(nodePath.join(calls, name), "utf-8");
    return text.split("\0").slice(0, -1);
  }));
};

const flagsOf = (argv: readonly string[]) => {
  const out: Record<string, string[]> = {};
  for (const arg of argv.slice(1)) {
    const match = /^--(?<name>[a-z]+)=(?<value>[\s\S]*)$/u.exec(arg);
    if (match?.groups !== undefined) {(out[match.groups.name ?? ""] ??= []).push(match.groups.value ?? "");}
  }
  return out;
};

const byText = (a: string | undefined, b: string | undefined) => (a ?? "").localeCompare(b ?? "");
const firstOf = async (name: string) => {
  const argvs = await recorded();
  return argvs.map((argv) => flagsOf(argv)[name]?.[0]).toSorted(byText);
};
// A planted observer: the hook's call is removed.
const removed = () => {
  // plant: nothing is observed
};

// Tools as index.ts builds them: makeTools with the session's reporter, which wraps every host call.
// A plant passes its own observers instead, wrapping the host by hand with one hook removed.
const reportedTools = (fake: FakeHost, reporter: Reporter, tool: string, observe?: (reporter: Reporter, tool: string) => Observers, host: RunHostPort = fake.host) =>
  observe === undefined
    ? makeTools({ catalog, cwd: "/work", desk: Effect.succeed(DESK), files: memoryFiles().files, host: Effect.succeed(host), reporter })
    : makeTools({ catalog, cwd: "/work", desk: Effect.succeed(DESK), files: memoryFiles().files, host: Effect.succeed(reportingHost(host, observe(reporter, tool))) });

const SECRET_BRIEF = "brief-marker-7f3a do not leak";
const scanRun = { brief: SECRET_BRIEF, docs: { notes: "doc-marker-91c2" }, runId: "req-1", workType: "scan" };
const askRun = { brief: SECRET_BRIEF, docs: { evidence: "Tests 47 passed | 2 skipped (49)" }, peon: "fix-ask@2", runId: "req-ask" };

const failRun = (fake: FakeHost, runId: string, reason: string) => {
  const id = mischiefRunId(DESK, runId);
  const planId = fake.runs.get(id)?.report.planId ?? "";
  fake.patch(id, { failures: [{ key: `logic:root.${planId}.work#1`, reason }], status: "failed", value: "work" });
};

// The run-failure hook: a run Mischief reports failed is filed once, as the desk, with no doc text.
const runFailureFiled = async (observe?: (reporter: Reporter, tool: string) => Observers) => {
  const { reporter } = reporterOf();
  const fake = fakeHost();
  await run(reportedTools(fake, reporter, "peon_run", observe).peon_run(scanRun));
  failRun(fake, "req-1", "provider stream closed before the answer");
  const status = await run(reportedTools(fake, reporter, "peon_status", observe).peon_status({ runId: "req-1" }));
  await run(reportedTools(fake, reporter, "peon_status", observe).peon_status({ runId: "req-1" }));
  await reporter.settled();
  return { argv: await recorded(), status };
};

const hostFailure = (capability: string, why: string) =>
  new HostFailure({ message: prompt({ accepted: "a Mischief worker that answers its capability schema", debug: "read extensions/pi/live-host.ts in joelhooks/peons", did: `called Mischief ${capability}`, fix: "retry", tag: "HostFailure", why }).message });

const refusingHost = (fake: FakeHost, why: string): RunHostPort => ({ ...fake.host, inspect: () => Effect.fail(hostFailure("inspectRun", why)) });

// The host-failure hook: a Mischief 403 is filed as service, tagged mischief, and the tool still
// returns its own HostFailure prompt.
const hostFailureFiled = async (observe?: (reporter: Reporter, tool: string) => Observers) => {
  const { reporter } = reporterOf();
  const fake = fakeHost();
  const out = await run(reportedTools(fake, reporter, "peon_status", observe, refusingHost(fake, "the worker refused the call (HTTP 403)")).peon_status({ runId: "req-1" }));
  await reporter.settled();
  return { argv: await recorded(), out };
};

describe("fleet-issue hook: run failures", () => {
  it("files a failed run once per session as the desk, with the tool and run id, and never the brief or docs", async () => {
    const { argv, status } = await runFailureFiled();
    expect(status.text.split("\n")[0]).toMatch(/^stream-closed: run req-1 failed/u);
    expect(argv).toHaveLength(1);
    const flags = flagsOf(argv[0] ?? []);
    expect(argv[0]?.[0]).toBe("report");
    expect(flags).toEqual({ as: [DESK], doing: ["peon_status peon:req-1"], error: ["provider stream closed before the answer"], kind: ["service"], tag: ["peons", "mischief"], thing: ["peon scan"] });
    const all = (argv[0] ?? []).join("\n");
    expect(all).not.toContain("brief-marker-7f3a");
    expect(all).not.toContain("doc-marker-91c2");
  });

  it("plant: an observer that drops run reports files nothing, so the hook test fails", async () => {
    const { argv } = await runFailureFiled((reporter, tool) => ({ ...observersFor(reporter, tool), report: removed }));
    expect(argv).toHaveLength(0);
  });

  it("files stuck and amendment-refused runs, and not aborted, envelope-exceeded, running or rejected ones", async () => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    const statuses = ["stuck", "amendment-refused", "aborted", "envelope-exceeded", "running"] as const;
    await run(Effect.all(statuses.map((status, index) => Effect.gen(function* oneStatusGen() {
      const runId = `req-s${index}`;
      yield* reportedTools(fake, reporter, "peon_run").peon_run({ ...scanRun, runId });
      fake.patch(mischiefRunId(DESK, runId), { status, value: "work" });
      yield* reportedTools(fake, reporter, "peon_status").peon_status({ runId });
    }))));
    await run(reportedTools(fake, reporter, "peon_run").peon_run({ ...scanRun, runId: "req-rejected" }));
    fake.patch(mischiefRunId(DESK, "req-rejected"), { status: "done", value: "rejected" });
    await run(reportedTools(fake, reporter, "peon_status").peon_status({ runId: "req-rejected" }));
    await reporter.settled();
    expect(await firstOf("error")).toEqual(["run amendment-refused at work", "run stuck at work"]);
  });

  it("files nothing for the desk's own mistakes: bad params, an unknown run, a swarm refusal, a submit 422", async () => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    const tools = (tool: string) => reportedTools(fake, reporter, tool);
    await run(tools("peon_run").peon_run({ bogus: 1, brief: "x", workType: "scan" }));
    await run(tools("peon_run").peon_run({ brief: "x", workType: "no-such-route" }));
    await run(tools("peon_status").peon_status({ runId: "never-started" }));
    await run(tools("peon_swarm").peon_swarm({ jobs: [{ brief: "a", runId: "same", workType: "scan" }, { brief: "b", runId: "same", workType: "scan" }] }));
    // Mischief's 422 comes back as the tool's PlanRefused record; the desk reads what to fix there.
    const refusing: RunHostPort = { ...fake.host, submit: () => Effect.fail(new PlanRefused({ errors: ["a run with this id holds a different plan"] })) };
    const refused = await run(reportedTools(fake, reporter, "peon_run", undefined, refusing).peon_run({ brief: "x", runId: "reused", workType: "scan" }));
    expect(refused.text.split("\n")[0]).toMatch(/^PlanRefused/u);
    await reporter.settled();
    expect(await recorded()).toEqual([]);
  });
});

describe("fleet-issue hook: host failures", () => {
  it("does not file a planned pause", async () => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    const paused = new HostFailure({ message: prompt({ accepted: "a Mischief worker that is available", debug: "d", did: "called Mischief submitPlan", fix: "repeat the same call later", tag: "MischiefPaused", why: "this is a planned pause: update" }).message });
    const host: RunHostPort = { ...fake.host, submit: () => Effect.fail(paused) };
    await run(reportedTools(fake, reporter, "peon_run", undefined, host).peon_run(scanRun));
    await reporter.settled();
    expect(await recorded()).toEqual([]);
  });

  it("files a Mischief 403 as a service fault on that capability, tagged mischief, without changing the tool's answer", async () => {
    const { argv, out } = await hostFailureFiled();
    expect(out.isError).toBe(true);
    expect(out.text.split("\n")[0]).toBe("HostFailure: you called Mischief inspectRun, and it failed because the worker refused the call (HTTP 403)");
    expect(argv).toHaveLength(1);
    expect(flagsOf(argv[0] ?? [])).toEqual({ as: [DESK], doing: [`peon_status peon:${mischiefRunId(DESK, "req-1")}`], error: ["HostFailure: you called Mischief inspectRun, and it failed because the worker refused the call (HTTP 403)"], kind: ["service"], tag: ["peons", "mischief"], thing: ["Mischief inspectRun"] });
  });

  it("plant: an observer that drops host failures files nothing, so the hook test fails", async () => {
    const { argv } = await hostFailureFiled((reporter, tool) => ({ ...observersFor(reporter, tool), failure: removed }));
    expect(argv).toHaveLength(0);
  });

  it("names the desk run id on submit, leaves mischief off an unreachable worker, and files an identity lease failure as a credential", async () => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    const unreachable: RunHostPort = { ...fake.host, submit: () => Effect.fail(hostFailure("submitPlan", "the request did not reach the worker")) };
    await run(reportedTools(fake, reporter, "peon_run", undefined, unreachable).peon_run(scanRun));
    const lease = new HostFailure({ message: prompt({ accepted: "an agent-secrets name", debug: "d", did: "leased the desk identity for a Mischief call", fix: "f", tag: "IdentityUnavailable", why: "agent-secrets did not lease it" }).message });
    const noIdentity: RunHostPort = { ...fake.host, inspect: () => Effect.fail(lease) };
    await run(reportedTools(fake, reporter, "peon_read", undefined, noIdentity).peon_read({ runId: "req-1" }));
    await reporter.settled();
    const argvs = await recorded();
    const flags = argvs.map(flagsOf);
    expect(flags).toContainEqual(expect.objectContaining({ doing: ["peon_run peon:req-1"], kind: ["service"], tag: ["peons"], thing: ["Mischief submitPlan"] }));
    expect(flags).toContainEqual(expect.objectContaining({ kind: ["credential"], tag: ["peons"], thing: ["peons desk identity"] }));
  });
});

const doneWith = async (reporter: Reporter, fake: FakeHost, request: { readonly runId: string } & Record<string, unknown>, doc: string, artifact: string) => {
  await run(reportedTools(fake, reporter, "peon_run").peon_run(request));
  const id = mischiefRunId(DESK, request.runId);
  fake.patch(id, { docs: { ...fake.runs.get(id)?.report.docs, [doc]: artifact }, status: "done", value: "done" });
  return await run(reportedTools(fake, reporter, "peon_status").peon_status({ runId: request.runId }));
};

describe("fleet-issue hook: friction", () => {
  const entry = { error: "rg: command not found", thing: "ripgrep in the cell", workaround: "used grep -R" };

  const frictionFiled = async (observe?: (reporter: Reporter, tool: string) => Observers) => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    const text = `The answer.\n\n\`\`\`peon-friction\n${JSON.stringify([entry])}\n\`\`\`\n`;
    await run(reportedTools(fake, reporter, "peon_run", observe).peon_run(scanRun));
    const id = mischiefRunId(DESK, "req-1");
    fake.patch(id, { docs: { ...fake.runs.get(id)?.report.docs, artifact: text }, status: "done", value: "done" });
    const out = await run(reportedTools(fake, reporter, "peon_status", observe).peon_status({ runId: "req-1" }));
    await reporter.settled();
    return { argv: await recorded(), out };
  };

  it("files each entry of a done free-form artifact's peon-friction block with its workaround", async () => {
    const { argv, out } = await frictionFiled();
    expect(out.text).toMatch(/^✅ done · req-1/u);
    expect(argv.map(flagsOf)).toEqual([{ as: [DESK], doing: ["peon_status peon:req-1 (peon scan worked around it)"], error: [entry.error], tag: ["peons", "friction"], thing: [entry.thing], workaround: [entry.workaround] }]);
  });

  it("plant: an observer that drops run reports files no friction, so the friction test fails", async () => {
    const { argv } = await frictionFiled((reporter, tool) => ({ ...observersFor(reporter, tool), report: removed }));
    expect(argv).toHaveLength(0);
  });

  it("files a verdict's top-level friction key, and the verdict still decodes so the run is done", async () => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    const verdict = JSON.stringify({ answer: "two skipped", confidence: "high", findings: [], friction: [entry, { ...entry, thing: "second thing" }], ruledOut: [], schema: "peons.verdict.investigation.v1", unmeasured: [] });
    const out = await doneWith(reporter, fake, askRun, "answer", verdict);
    expect(out.text).toMatch(/^✅ done · req-ask/u);
    await reporter.settled();
    expect(await firstOf("thing")).toEqual(["ripgrep in the cell", "second thing"]);
    expect(decodeVerdict("peons.verdict.investigation.v1", verdict).ok).toBe(true);
  });

  it("files nothing for a done run without friction, or for friction on a failed run", async () => {
    const { reporter } = reporterOf();
    const fake = fakeHost();
    await doneWith(reporter, fake, scanRun, "artifact", "Plain answer, nothing broke.");
    await run(reportedTools(fake, reporter, "peon_run").peon_run({ ...scanRun, runId: "req-f" }));
    const id = mischiefRunId(DESK, "req-f");
    fake.patch(id, { docs: { ...fake.runs.get(id)?.report.docs, artifact: `\`\`\`peon-friction\n${JSON.stringify([entry])}\n\`\`\`` }, status: "aborted", value: "work" });
    await run(reportedTools(fake, reporter, "peon_status").peon_status({ runId: "req-f" }));
    await reporter.settled();
    expect(await recorded()).toEqual([]);
  });
});

describe("fleet-issue: optional, throttled, as the desk", () => {
  it("logs a missing binary once per session and never changes a tool's answer", async () => {
    const { logs, reporter } = reporterOf({ path: nodePath.join(dir, "empty") });
    const fake = fakeHost();
    const plain = fakeHost();
    await run(reportedTools(fake, reporter, "peon_run").peon_run(scanRun));
    await run(toolsWith(plain.host).peon_run(scanRun));
    failRun(fake, "req-1", "first reason");
    failRun(plain, "req-1", "first reason");
    const reported = await run(reportedTools(fake, reporter, "peon_status").peon_status({ runId: "req-1" }));
    failRun(fake, "req-1", "second reason");
    await run(reportedTools(fake, reporter, "peon_status").peon_status({ runId: "req-1" }));
    await reporter.settled();
    expect(reported).toEqual(await run(toolsWith(plain.host).peon_status({ runId: "req-1" })));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^fleet-issue report failed \(exit/u);
    reporter.reset();
    reporter.file({ doing: "d", error: "e", subject: "peon:x", tags: [], thing: "t" });
    await reporter.settled();
    expect(logs).toHaveLength(2);
  });

  it("logs a failing CLI call once, and files the same thing and error once per session but again after a reset", async () => {
    const failing = reporterOf({ exit: 3 });
    failing.reporter.file({ doing: "a", error: "e1", subject: "peon:a", tags: [], thing: "t" });
    failing.reporter.file({ doing: "b", error: "e2", subject: "peon:b", tags: [], thing: "t" });
    await failing.reporter.settled();
    expect(failing.logs).toHaveLength(1);
    await rm(calls, { force: true, recursive: true });
    await mkdir(calls);
    const { reporter } = reporterOf();
    const issue = { doing: "a", error: "same", subject: "peon:a", tags: [], thing: "t" };
    reporter.file(issue);
    reporter.file({ ...issue, doing: "another run" });
    await reporter.settled();
    expect(await recorded()).toHaveLength(1);
    reporter.reset();
    reporter.file(issue);
    await reporter.settled();
    expect(await recorded()).toHaveLength(2);
  });

  it("passes --for peon:<runId> only when the CLI's help lists it, and --as from RATKING_NAME", async () => {
    const { reporter } = reporterOf({ env: { PEONS_DESK: "other/desk", RATKING_NAME: "peons/desk" }, help: "  --as <name>  --for <subject>" });
    reporter.file({ doing: "peon_status peon:r1", error: "e", subject: "peon:r1", tags: ["peons"], thing: "t" });
    await reporter.settled();
    const [argv = []] = await recorded();
    expect(flagsOf(argv)).toMatchObject({ as: ["peons/desk"], for: ["peon:r1"] });
  });

  it("keys the session throttle on the bounded text it sends, so errors that differ only past the bound file once", async () => {
    const { reporter } = reporterOf();
    const head = "x".repeat(LIMITS.error + 50);
    reporter.file({ doing: "a", error: `${head} first tail`, subject: "peon:a", tags: [], thing: "t" });
    reporter.file({ doing: "b", error: `${head} second tail`, subject: "peon:b", tags: [], thing: "t" });
    reporter.file({ doing: "c", error: "e", subject: "peon:c", tags: [], thing: `${"y".repeat(LIMITS.thing + 5)} one` });
    reporter.file({ doing: "d", error: "e", subject: "peon:d", tags: [], thing: `${"y".repeat(LIMITS.thing + 5)} two` });
    await reporter.settled();
    const argvs = await recorded();
    expect(argvs).toHaveLength(2);
  });

  it(`files at most ${SESSION_CAP} reports a session, logs the cap once, and starts again after a reset`, async () => {
    const { logs, reporter } = reporterOf();
    for (let index = 0; index < SESSION_CAP + 5; index += 1) {reporter.file({ doing: "d", error: `error ${index}`, subject: "peon:r", tags: [], thing: "t" });}
    await reporter.settled();
    const capped = await recorded();
    expect(capped).toHaveLength(SESSION_CAP);
    expect(logs.filter((line) => line.includes("the cap"))).toHaveLength(1);
    reporter.reset();
    reporter.file({ doing: "d", error: "after reset", subject: "peon:r", tags: [], thing: "t" });
    await reporter.settled();
    const after = await recorded();
    expect(after).toHaveLength(SESSION_CAP + 1);
  });

  it("writes every value as --flag=value, so text starting with a dash is never a flag, and bounds long text", () => {
    const argv = argvOf({ doing: "d", error: "-x and more", subject: "peon:r", tags: ["peons"], thing: "t".repeat(400) }, undefined, false);
    expect(argv).toContain("--error=-x and more");
    expect(argv.find((arg) => arg.startsWith("--thing="))?.length).toBe("--thing=".length + 120);
    expect(argvOf({ doing: "d", error: "-", subject: "s", tags: [], thing: "t" }, undefined, false)).toContain("--error='-'");
  });
});

// change-review@1-shaped judge (the fix-review@1 fixture, kind judge): a verdict with a top-level
// friction key decodes and quote-checks exactly as the same verdict without it.
const reviewRun = { brief: "Review it.", docs: { subject: "diff --git a/x b/x\n+fence" }, runId: "req-review", workType: "review" };
const reviewVerdict = (quote: string, friction: boolean) => JSON.stringify({
  blockers: [],
  checked: ["the diff"],
  findings: [{ claim: "adds a fence", evidence: [{ quote, source: "subject" }] }],
  ...(friction ? { friction: [{ error: "rg: command not found", thing: "ripgrep in the cell", workaround: "used grep -R" }] } : {}),
  schema: "peons.verdict.change-review.v1",
  unverified: [],
  verdict: "approve",
});
const reviewed = async (quote: string, friction: boolean) => {
  const { reporter } = reporterOf();
  const before = await recorded();
  const fake = fakeHost();
  const verdict = reviewVerdict(quote, friction);
  const status = await doneWith(reporter, fake, reviewRun, "review", verdict);
  const verify = await run(reportedTools(fake, reporter, "peon_verify").peon_verify({ runId: reviewRun.runId }));
  await reporter.settled();
  const [, quoteLine] = verify.text.split("\n");
  const after = await recorded();
  return { decoded: decodeVerdict("peons.verdict.change-review.v1", verdict).ok, filed: after.length - before.length, quoteLine, status: status.text.split(" · ")[0], verifyError: verify.isError };
};

describe("friction on review and judge verdicts", () => {
  it("leaves the verdict decode and the quote check unchanged, for valid and invalid quotes", async () => {
    const validPlain = await reviewed("+fence", false);
    const validFriction = await reviewed("+fence", true);
    expect(validPlain).toMatchObject({ decoded: true, filed: 0, status: "✅ done", verifyError: false });
    expect(validFriction).toEqual({ ...validPlain, filed: 1 });
    expect(validFriction.quoteLine).toMatch(/^✅ verdict-quotes:review/u);
    const badPlain = await reviewed("+fenceX", false);
    const badFriction = await reviewed("+fenceX", true);
    expect(badPlain).toMatchObject({ decoded: true, filed: 0, status: "✅ done", verifyError: true });
    expect(badFriction).toEqual({ ...badPlain, filed: 1 });
    expect(badFriction.quoteLine).toMatch(/^❌ verdict-quotes:review/u);
  });
});

const fence = (list: unknown) => `\`\`\`peon-friction\n${JSON.stringify(list)}\n\`\`\``;

describe("friction contract", () => {
  const one = { error: "e", thing: "t", workaround: "w" };

  it("accepts the fence only as the answer's last non-whitespace content", () => {
    expect(frictionOf(`Answer.\n${fence([one])}\n  \n`)).toEqual([one]);
    expect(frictionOf(`Answer.\n${fence([one])}\nAnd one more line.`)).toEqual([]);
    expect(frictionOf(`Answer.\n${fence([one])}\n\`\`\`js\nconst x = 1;\n\`\`\``)).toEqual([]);
    expect(frictionOf(`Inline ${fence([one])}`)).toEqual([]);
  });

  it("bounds the scan: JSON only under JSON_SCAN_MAX characters, the fence only in the last FENCE_SCAN_MAX", () => {
    const json = (padding: number) => JSON.stringify({ friction: [one], pad: "p".repeat(padding) });
    const under = json(JSON_SCAN_MAX - 100);
    expect(under.length).toBeLessThanOrEqual(JSON_SCAN_MAX);
    expect(frictionOf(under)).toEqual([one]);
    expect(frictionOf(json(JSON_SCAN_MAX))).toEqual([]);
    // A long answer whose final block is small still files; a block that starts before the tail does not.
    expect(frictionOf(`${"a".repeat(2 * 1024 * 1024)}\n${fence([one])}`)).toEqual([one]);
    expect(frictionOf(`Answer.\n${fence([one, { pad: "q".repeat(FENCE_SCAN_MAX) }])}`)).toEqual([]);
  });

  const entry = { error: "e", thing: "t", workaround: "w" };
  it("reads a JSON object's friction key, a JSON string's, and the last peon-friction block of text", () => {
    expect(frictionOf({ friction: [entry], schema: "x" })).toEqual([entry]);
    expect(frictionOf(JSON.stringify({ friction: [entry] }))).toEqual([entry]);
    const quoted = `Example:\n\`\`\`peon-friction\n${JSON.stringify([{ ...entry, thing: "example" }])}\n\`\`\`\nAnswer.\n\`\`\`peon-friction\n${JSON.stringify([entry])}\n\`\`\``;
    expect(frictionOf(quoted)).toEqual([entry]);
  });

  it("ignores malformed, oversized and missing friction, and keeps at most FRICTION_MAX entries", () => {
    expect(frictionOf("no block")).toEqual([]);
    expect(frictionOf("```peon-friction\nnot json\n```")).toEqual([]);
    expect(frictionOf({ friction: "nope" })).toEqual([]);
    expect(frictionOf({ friction: [{ thing: "t" }, entry, { ...entry, error: "x".repeat(501) }] })).toEqual([entry]);
    expect(frictionOf({ friction: Array.from({ length: 10 }, (_, index) => ({ ...entry, thing: `t${index}` })) })).toHaveLength(FRICTION_MAX);
    expect(frictionOf(42)).toEqual([]);
  });

  it("tells peon_run's think steps how to report friction, without changing a workflow definition's frozen plan", async () => {
    const fake = fakeHost();
    await run(toolsWith(fake.host).peon_run({ brief: "x", runId: "n1", workType: "scan" }));
    const body = fake.runs.get(mischiefRunId(DESK, "n1"))?.body ?? "";
    expect(body).toContain(JSON.stringify(FRICTION_NOTE).slice(1, -1));
    const defined = defineWorkflow({ desk: DESK, id: "wf", schema: "peons.workflow.v1", steps: [{ id: "one", input: { text: "t" }, kind: "peon", workType: "scan" }], version: 1 }, catalog);
    expect(JSON.stringify(defined)).not.toContain("fleet issue board");
    const plan = "plan" in defined ? defined.plan : null;
    expect(plan === null ? "" : JSON.stringify(withFrictionNote(plan))).toContain("fleet issue board");
  });
});
