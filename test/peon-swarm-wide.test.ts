import { Effect, Schema } from "effect";
import { expect, it, vi } from "vitest";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import { HostFailure, PlanRefused } from "../extensions/pi/host.ts";
import type { RunHostPort } from "../extensions/pi/host.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import * as compiler from "../src/compile.ts";
import { ARTIFACT_DOC, mischiefRunId } from "../src/compile.ts";
import type { RunReport } from "../src/run-report.ts";
import { DESK, ROOT, fakeHost, memoryFiles, run } from "./support.ts";

const Data = Schema.Struct({ results: Schema.Array(Schema.Unknown), runIds: Schema.Array(Schema.String) });
const dataOf = Schema.decodeUnknownSync(Data);
const briefsOf = (size: number) => Array.from({ length: size }, (_, index) => `Locate callers in evidence slice ${index}.`);
const setup = async () => {
  const catalog = await run(loadCatalog(ROOT).pipe(Effect.orDie));
  const fake = fakeHost();
  const { files, store } = memoryFiles();
  const toolsFor = (host: RunHostPort = fake.host) => makeTools({ catalog, cwd: "/work", desk: Effect.succeed(DESK), files, host: Effect.succeed(host) });
  return { fake, store, toolsFor };
};

it("queues and replays all 512 jobs by their frozen DeepSeek route, with a bounded fake-host submit time", async () => {
  const { fake, store, toolsFor } = await setup();
  const tools = toolsFor({
    ...fake.host,
    inspect: (id) => fake.host.inspect(id).pipe(Effect.delay("2 millis")),
    submit: (id, plan, docs) => fake.host.submit(id, plan, docs).pipe(Effect.delay("2 millis")),
  });
  // One explicit override plus 511 jobs relying on skim's provider-qualified routing entry.
  const input = { briefs: briefsOf(511), jobs: [{ brief: "Find definitions.", model: "deepseek", workType: "research" }], swarmId: "wide", workType: "skim" };
  const start = performance.now();
  const submitted = await run(tools.peon_swarm(input));
  const elapsed = performance.now() - start;
  console.info(`512 fake-host submissions (2 ms per inspect/submit): ${Math.round(elapsed)} ms`);
  expect(elapsed).toBeLessThan(60_000);
  expect(submitted.isError, submitted.text).toBe(false);
  const data = dataOf(submitted.data);
  expect(data.runIds).toEqual(Array.from({ length: 512 }, (_, index) => `wide-${index}`));
  expect(data.results).toHaveLength(512);
  expect(new Set(fake.calls.submit).size).toBe(512);
  expect(submitted.text).toContain("512 running");
  expect(submitted.text.split("\n").length).toBeLessThanOrEqual(23);
  expect(submitted.text).toContain("tool details");

  // A fresh desk adapter with the same manifest and host, no in-memory run cache.
  const replay = await run(toolsFor().peon_swarm(input));
  expect(replay.isError, replay.text).toBe(false);
  expect(replay.data).toEqual(submitted.data);
  expect(fake.calls.submit).toHaveLength(512);
  expect(store.size).toBe(1);
}, 60_000);

it("resumes a partially submitted 512-job swarm after the host stores a run but its reply is lost", async () => {
  const { fake, toolsFor } = await setup();
  const dropped = mischiefRunId(DESK, "partial-16");
  const tools = toolsFor({
    ...fake.host,
    submit: (id, plan, docs) => fake.host.submit(id, plan, docs).pipe(
      Effect.filterOrFail(() => id !== dropped, () => new HostFailure({ message: "fake host lost its reply after storing the run" })),
    ),
  });
  const input = { briefs: briefsOf(512), model: "deepseek", swarmId: "partial" };
  const first = await run(tools.peon_swarm(input));
  expect(first.text).toContain("lost its reply");
  expect(fake.runs.has(dropped)).toBe(true);
  expect(fake.calls.submit.length).toBeLessThan(512);
  const partial = await run(toolsFor().peon_status({ swarmId: input.swarmId }));
  expect(partial.data).toMatchObject({ counts: { missing: 512 - fake.runs.size, running: fake.runs.size } });
  expect(partial.text.split("\n")).toHaveLength(22);

  const resumed = await run(toolsFor().peon_swarm(input));
  expect(resumed.isError, resumed.text).toBe(false);
  expect(dataOf(resumed.data).results).toHaveLength(512);
  expect(fake.calls.submit).toHaveLength(512);
  expect(new Set(fake.calls.submit).size).toBe(512);
});

it("refuses 65 mixed or 513 DeepSeek jobs and leaves 64 mixed jobs unchanged", async () => {
  const { fake, store, toolsFor } = await setup();
  const tools = toolsFor();
  const mixed = { briefs: briefsOf(64), jobs: [{ brief: "Read a slice with Luna.", model: "luna" }], model: "deepseek" };
  const oversized = briefsOf(513);
  const inputs = [mixed, { briefs: oversized, workType: "skim" }, { jobs: oversized.map((brief) => ({ brief, workType: "skim" })) }];
  const refusals = await Promise.all(inputs.map(async (input) => await run(tools.peon_swarm(input))));
  for (const refused of refusals) {
    expect(refused.text).toMatch(/^SwarmRefused:/u);
    expect(refused.text).toContain("64");
    expect(refused.text).toContain("512");
    expect(refused.text).toContain("share cliproxy capacity with interactive agents");
  }
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
  expect(store.size).toBe(0);

  const started = await run(tools.peon_swarm({ ...mixed, briefs: briefsOf(63), swarmId: "narrow" }));
  expect(started.isError, started.text).toBe(false);
  expect(started.text.split("\n")).toHaveLength(66);
  const status = await run(tools.peon_status({ swarmId: "narrow" }));
  expect(status.text.split("\n")).toHaveLength(65);
});

it.each([
  { accepted: true, count: 512, mixed: false },
  { accepted: false, count: 513, mixed: false },
  { accepted: true, count: 64, mixed: true },
  { accepted: false, count: 65, mixed: true },
])("checks the raw jobs array at $count entries (mixed: $mixed)", async ({ accepted, count, mixed }) => {
  const { fake, toolsFor } = await setup();
  const jobs = briefsOf(count).map((brief, index) => ({ brief, model: mixed && index === count - 1 ? "luna" : "deepseek", workType: "scan" }));
  const out = await run(toolsFor().peon_swarm({ jobs }));
  expect(out.isError, out.text).toBe(!accepted);
  expect(fake.calls.submit).toHaveLength(accepted ? count : 0);
  if (!accepted) {expect(out).toMatchObject({ data: { tag: "SwarmRefused" } });}
});

it.each([{ count: 513, mixed: false }, { count: 65, mixed: true }])("refuses $count jobs for size before checking an invalid doc slug", async ({ count, mixed }) => {
  const { fake, toolsFor } = await setup();
  const out = await run(toolsFor().peon_swarm({
    briefs: briefsOf(count - 1),
    jobs: [{ brief: "Read this.", docs: { invalid_slug: "source" }, model: mixed ? "luna" : "deepseek" }],
    model: "deepseek",
    workType: "scan",
  }));
  expect(out).toMatchObject({ data: { tag: "SwarmRefused" }, isError: true });
  expect(out.text).toContain(`${count} jobs exceed`);
  expect(out.text).not.toContain("invalid_slug");
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
});

it.each([false, true])("refuses a wide swarm with an earlier Sol think and a DeepSeek final step (bad doc slug: %s)", async (badSlug) => {
  const { fake, store, toolsFor } = await setup();
  // Current DeepSeek profiles compile a single think. Exercise a future multi-step plan at the compiler seam.
  const { compileRun } = compiler;
  using spy = vi.spyOn(compiler, "compileRun").mockImplementation((...args) => {
    const compiled = compileRun(...args);
    if (compiled instanceof compiler.Prompt || args[0].runId !== "two-models-0") {return compiled;}
    const { plan } = compiled;
    return {
      ...compiled,
      plan: {
        ...plan,
        envelope: { ...plan.envelope, models: ["deepseek", "sol"] },
        machine: {
          ...plan.machine,
          initial: "prepare",
          states: {
            ...plan.machine.states,
            prepare: { meta: { step: { agent: { model: "sol" }, kind: "think", prompt: "Prepare the evidence." } }, on: { done: { target: plan.machine.initial } } },
          },
        },
      },
    };
  });
  const out = await run(toolsFor().peon_swarm({
    briefs: briefsOf(64),
    jobs: [{ brief: "Probe the first think.", ...(badSlug ? { docs: { invalid_slug: "evidence" } } : {}), runId: "two-models-0" }],
    swarmId: "two-models",
    workType: "skim",
  }));
  expect(spy).toHaveBeenCalledTimes(65);
  expect(out).toMatchObject({ data: { tag: "SwarmRefused" }, isError: true });
  expect(out.text).toContain("65 jobs exceed");
  expect(out.text).not.toContain("invalid_slug");
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
  expect(store.size).toBe(0);
});

it("still refuses invalid doc slugs in a wide all-DeepSeek swarm before submitting", async () => {
  const { fake, store, toolsFor } = await setup();
  const out = await run(toolsFor().peon_swarm({ briefs: briefsOf(64), jobs: [{ brief: "Read this.", docs: { invalid_slug: "source" } }], workType: "skim" }));
  expect(out).toMatchObject({ data: { tag: "ParamsRefused" }, isError: true });
  expect(out.text).toContain('jobs[0].docs slug "invalid_slug"');
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
  expect(store.size).toBe(0);
});

it("keeps wide preflight refusals compact without allowing DeepSeek reviews", async () => {
  const { fake, store, toolsFor } = await setup();
  const out = await run(toolsFor().peon_swarm({ briefs: briefsOf(65), model: "deepseek", workType: "review" }));
  expect(out.isError).toBe(true);
  const Refusals = Schema.Struct({ refusals: Schema.Array(Schema.Struct({ index: Schema.Int, text: Schema.String })) });
  const { refusals } = Schema.decodeUnknownSync(Refusals)(out.data);
  expect(refusals.map(({ index }) => index)).toEqual(briefsOf(65).map((_, index) => index));
  expect(refusals.every(({ text }) => text.includes("ModelRefused"))).toBe(true);
  expect(out.text).toContain("45 more refusals in tool details");
  expect(out.text.split("\n").length).toBeLessThanOrEqual(24);
  expect(fake.calls.submit).toEqual([]);
  expect(store.size).toBe(0);
});

const previewId = (index: number) => mischiefRunId(DESK, `preview-${index}`);
const previewSettlement = (report: RunReport): Partial<RunReport> => {
  if (report.runId === previewId(62)) {return { status: "failed" };}
  if (report.runId === previewId(63)) {return { question: { answered: 0, key: "work", options: ["answer"], question: "Need evidence?" }, status: "waiting-for-joel" };}
  return { docs: { ...report.docs, [ARTIFACT_DOC]: "Gathered evidence" }, status: "done" };
};

it("previews wide submit and status results with failures, refusals and blocks before completions", async () => {
  const { fake, toolsFor } = await setup();
  const tools = toolsFor({
    ...fake.host,
    submit: (runId, plan, docs) => {
      if (runId === previewId(64)) {return Effect.fail(new PlanRefused({ errors: ["fake refusal"] }));}
      return fake.host.submit(runId, plan, docs).pipe(Effect.map((report) => {
        const change = previewSettlement(report);
        fake.patch(runId, change);
        return { ...report, ...change };
      }));
    },
  });
  const started = await run(tools.peon_swarm({ briefs: briefsOf(65), swarmId: "preview", workType: "skim" }));
  expect(started.text).toMatch(/62 done · 1 failed · 1 blocked · 1 refused/u);
  expect(started.text.split("\n").slice(1, 5)).toEqual([
    expect.stringContaining("run preview-62 failed"), expect.stringContaining("run preview-64 was refused"),
    expect.stringContaining("blocked · preview-63"), expect.stringContaining("done · preview-0"),
  ]);
  expect(started.text.split("\n").length).toBeLessThanOrEqual(23);
  expect(dataOf(started.data).results).toHaveLength(65);

  const status = await run(tools.peon_status({ swarmId: "preview" }));
  expect(status.text.split("\n").slice(1, 5)).toEqual([
    expect.stringContaining("run preview-62 failed"), expect.stringContaining("blocked · preview-63"),
    expect.stringContaining("missing · preview-64"), expect.stringContaining("done · preview-0"),
  ]);
  expect(status.text).toContain("more runs in tool details");
  expect(status.text.split("\n").length).toBeLessThanOrEqual(22);
  expect(status.data).toMatchObject({ counts: { blocked: 1, done: 62, failed: 1, missing: 1 } });
  const statusData = dataOf(status.data);
  expect(statusData.runIds).toEqual(dataOf(started.data).runIds);
  expect(statusData.results).toHaveLength(65);
  expect(statusData.results[64]).toBeNull();
});
