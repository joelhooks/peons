import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import { checkSubmission, isCompound, isFinal, mischiefRunId, sha256 } from "../src/compile.ts";
import type { MischiefSubmission } from "../src/compile.ts";
import { WORKSPACE_TOOLS } from "../src/contract.ts";
import { RunReport } from "../src/run-report.ts";
import { DESK, ROOT, fakeHost, memoryFiles, run } from "./support.ts";

const liveCatalog = await Effect.runPromise(loadCatalog(ROOT));
const checkout = { repo: "example/docs", sha: "a".repeat(40) };
const job = { brief: "Check the public release notes.", workType: "research" };

const fixture = (peonTools?: "on" | "off") => {
  const fake = fakeHost();
  const submissions: { docs: Readonly<Record<string, Schema.Json>>; plan: MischiefSubmission; runId: string }[] = [];
  const host: typeof fake.host = { ...fake.host, submit: (runId, plan, docs) => {
    submissions.push({ docs, plan, runId });
    return fake.host.submit(runId, plan, docs);
  } };
  const tools = makeTools({ catalog: liveCatalog, checkout: true, cwd: "/work", desk: Effect.succeed(DESK), files: memoryFiles().files, host: Effect.succeed(host), ...(peonTools === undefined ? {} : { peonTools }) });
  return { fake, submissions, tools };
};

const plansHash = async (peonTools?: "off", explicit?: readonly string[]) => {
  const { submissions, tools } = fixture(peonTools);
  const grant = explicit === undefined ? {} : { tools: explicit };
  const single = await run(tools.peon_run({ ...job, ...grant }));
  expect(single.isError, single.text).toBe(false);
  const swarm = await run(tools.peon_swarm({ ...grant, jobs: [
    { ...job, workType: "skim" },
    { ...job, checkout },
    { ...job, docs: { evidence: "release notes" }, workType: "investigation" },
    { ...job, docs: { subject: "diff" }, workType: "review" },
  ] }));
  expect(swarm.isError, swarm.text).toBe(false);
  expect(submissions).toHaveLength(5);
  // #297 changes only the research checkout from Luna to Opus.
  const workspace = submissions.find(({ plan }) => plan.defaults.agent.workspace !== undefined);
  expect(workspace?.plan.defaults.agent).toMatchObject({ model: "opus", thinking: "high" });
  return sha256(JSON.stringify(submissions.map((body) => JSON.stringify(body)).toSorted()));
};

const allTools = ["web_search", "web_fetch", "github_search", "github_read"];
// investigation defaults to tools too, but its template needs caller docs, and Mischief withholds tools from those.
const grantedWorkTypes = new Set(["research", "gather", "scan", "skim"]);

const thinkAgent = (plan: MischiefSubmission) => {
  const node = plan.machine.states[plan.machine.initial];
  if (node === undefined || isFinal(node) || isCompound(node) || node.meta.step.kind !== "think") {throw new Error("expected the initial think step");}
  return node.meta.step.agent;
};

const expectGrants = (plan: MischiefSubmission | undefined, names: readonly string[]) => {
  if (plan === undefined) {throw new Error("expected a submitted plan");}
  expect(plan.envelope.tools).toEqual(names.length === 0 ? undefined : names);
  expect(thinkAgent(plan)?.tools).toEqual(names.length === 0 ? undefined : names);
};

describe("peon research tools", () => {
  it.each([undefined, "off"] as const)("keeps submit bytes stable with the workspace model fix and peonTools=%s", async (peonTools) => {
    const before = "315a59fa20d6a9c464b27405aefda2644383e5b318df52bb0653e0eb7822cda4";
    expect(await plansHash(peonTools)).toBe(before);
    expect(await plansHash(peonTools, ["web_fetch"])).toBe(before);
    expect(await plansHash(peonTools, [])).toBe(before);
  });

  const routeCases = Object.keys(liveCatalog.routing.scheme.concepts).flatMap((workType) => (["on", "off"] as const).map((peonTools) => ({ peonTools, workType })));
  it.each(routeCases)("gates $workType with peonTools=$peonTools, independent of route inheritance or model", async ({ peonTools, workType }) => {
    const docs: Partial<Record<string, Record<string, string>>> = {
      diagnosis: { evidence: "release notes" },
      investigation: { evidence: "release notes" },
      investigation_review: { evidence: "release notes" },
      review: { subject: "diff" },
    };
    // These existing Haiku/Sonnet routes need a gateway-supported model override.
    const override = ["bugfix", "refactor", "scan", "gather"].includes(workType) ? { model: "sol" } : {};
    const { submissions, tools } = fixture(peonTools);
    const result = await run(tools.peon_run({ ...job, docs: docs[workType] ?? {}, workType, ...override }));
    expect(result.isError, result.text).toBe(false);
    const expected = peonTools === "on" && grantedWorkTypes.has(workType) ? allTools : [];
    expectGrants(submissions[0]?.plan, expected);
  });

  it("grants tools to a DeepSeek research override and keeps shell grants for a checkout", async () => {
    const { submissions, tools } = fixture("on");
    const deepseek = await run(tools.peon_run({ ...job, model: "deepseek" }));
    const url = new URL("release-notes", "https://example.com/").href;
    const workspace = await run(tools.peon_run({ ...job, checkout, docs: { sources: `Fetch ${url}` } }));
    expect(deepseek.isError, deepseek.text).toBe(false);
    expect(workspace.isError, workspace.text).toBe(false);
    const [deep, checked] = submissions;
    expect(deep?.plan.envelope.models).toEqual(["deepseek"]);
    expectGrants(deep?.plan, allTools);
    if (checked === undefined) {throw new Error("expected the checkout submission");}
    const { plan } = checked;
    expect(plan.envelope.tools).toEqual([...allTools, ...WORKSPACE_TOOLS]);
    expect(plan.defaults.agent.workspace).toBeUndefined();
    expect(plan.machine.initial).toBe("research");
    const { research, work } = plan.machine.states;
    expect(research).toMatchObject({
      meta: { step: { agent: { tools: allTools }, writes: "peon-research" } }, on: { done: { target: "work" } },
    });
    if (research === undefined || isFinal(research) || isCompound(research) || research.meta.step.kind !== "think") {throw new Error("expected the research think");}
    expect(checked.docs["peon-input"]).not.toContain(url);
    expect(checked.docs["brief-sources"]).toContain(url);
    expect(research.meta.step.prompt).toContain("{{docs.brief-sources}}");
    expect(plan.machine.states.work).toMatchObject({ meta: { step: {
      agent: { tools: [...WORKSPACE_TOOLS], workspace: checkout }, writes: "artifact",
    } } });
    if (work === undefined || isFinal(work) || isCompound(work) || work.meta.step.kind !== "think") {throw new Error("expected the checkout think");}
    expect(work.meta.step.prompt).toContain("{{docs.peon-research}}");
    expect(checkSubmission(plan, Object.keys(checked.docs))).toEqual([]);
  });

  it("replaces defaults for a run and honors per-job overrides of shared swarm grants", async () => {
    const { submissions, tools } = fixture("on");
    const single = await run(tools.peon_run({ ...job, tools: [] }));
    expect(single.isError, single.text).toBe(false);
    expectGrants(submissions[0]?.plan, []);
    const result = await run(tools.peon_swarm({ jobs: [
      { ...job, model: "sol", runId: "opt-in", workType: "bugfix" },
      { ...job, runId: "opt-out", tools: [] },
      { ...job, runId: "own-list", tools: ["github_read"] },
    ], tools: ["web_fetch"] }));
    expect(result.isError, result.text).toBe(false);
    const expected = { "opt-in": ["web_fetch"], "opt-out": [], "own-list": ["github_read"] };
    for (const [runId, names] of Object.entries(expected)) {
      const submission = submissions.find((entry) => entry.runId === mischiefRunId(DESK, runId));
      expectGrants(submission?.plan, names);
    }
    const judge = await run(tools.peon_run({ brief: "Review the diff.", docs: { subject: "diff" }, peon: "change-review@1" }));
    expect(judge.isError, judge.text).toBe(false);
    expectGrants(submissions.at(-1)?.plan, []);
  });

  it("does not reuse a docs-only auto run or swarm when live tools are enabled", async () => {
    const off = fixture("off");
    const on = fixture("on");
    const oneOff = await run(off.tools.peon_run(job));
    const oneOn = await run(on.tools.peon_run(job));
    const swarmOff = await run(off.tools.peon_swarm({ briefs: [job.brief] }));
    const swarmOn = await run(on.tools.peon_swarm({ briefs: [job.brief] }));
    const same = await run(on.tools.peon_run({ ...job, tools: allTools.toReversed() }));
    expect([oneOff, oneOn, swarmOff, swarmOn, same].every(({ isError }) => !isError)).toBe(true);
    expect(oneOn.data).not.toEqual(oneOff.data);
    expect(swarmOn.data).not.toEqual(swarmOff.data);
    expect(same.data).toEqual(oneOn.data);
  });

  it("rejects unknown tool names before submitting any jobs", async () => {
    const { submissions, tools } = fixture("on");
    const results = await Promise.all([
      run(tools.peon_run({ ...job, tools: ["bash"] })),
      run(tools.peon_swarm({ jobs: [job, { ...job, tools: ["bash"] }] })),
    ]);
    for (const result of results) {
      expect(result).toMatchObject({ data: { tag: "ParamsRefused" }, isError: true });
      expect(result.text).toContain("web_search");
    }
    expect(submissions).toHaveLength(0);
  });

  it.each([
    { message: `Needs tool github_read. Grant it with tools: ["github_read"] (only when researchTools is on in the peons config, and with no docs attached) or pass the evidence as docs.`, refusal: { _tag: "NeedsTool", tool: "github_read" }, tag: "NeedsTool" },
    { message: 'refusal: {"_tag":"UnfamiliarRefusal","reason":"check the worker"}', refusal: { _tag: "UnfamiliarRefusal", reason: "check the worker" }, tag: "step-failed" },
    { message: 'refusal: {"_tag":"NeedsTool","tool":"future_tool"}', refusal: { _tag: "NeedsTool", tool: "future_tool" }, tag: "step-failed" },
  ])("shows $refusal in status and read without rejecting the report", async ({ message, refusal, tag }) => {
    const { fake, submissions, tools } = fixture("on");
    const runId = "missing-tool";
    const single = await run(tools.peon_run({ ...job, runId, tools: [] }));
    expect(single.isError, single.text).toBe(false);
    const id = submissions[0]?.runId;
    const report = id === undefined ? undefined : fake.runs.get(id)?.report;
    if (report === undefined) {throw new Error("expected an inspected run");}
    fake.patch(report.runId, Schema.decodeSync(RunReport)({ ...report, failures: [
      { key: "work", reason: "the brief needs live evidence", refusal },
    ], status: "failed" }));
    const status = await run(tools.peon_status({ runId }));
    const read = await run(tools.peon_read({ runId }));
    for (const result of [status, read]) {
      expect(result.data).toMatchObject({ result: { tag, type: "peon.failed" } });
      expect(result.text).toContain(message);
    }
    expect(read.isError).toBe(true);
  });
});
