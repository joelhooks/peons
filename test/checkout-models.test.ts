import { Effect, Schema } from "effect";
import { expect, it } from "vitest";

import { makeTools } from "../extensions/pi/tools.ts";
import { FROZEN_DOC, Frozen, Prompt, canonical, compileRun, decodeSubmission, selectModel, sha256 } from "../src/compile.ts";
import { PeonRequest } from "../src/contract.ts";
import { RouteRefused, resolveRoute } from "../src/routing.ts";
import { ThinkTemplate } from "../src/think-template.ts";
import { defineWorkflow } from "../src/workflow.ts";
import { defineComposition } from "../src/workflow-v2.ts";
import { DESK, catalog, fakeHost, memoryFiles, reviewTemplate, run } from "./support.ts";

const drovr = { repo: "Badass-Courses/DROVR", sha: "a".repeat(40) };
const other = { ...drovr, repo: "other/drovr" };
const brief = "Check the changes.";
const opusNames = ["opus", "claude-opus-5-5", "claude-opus-5-6"] as const;
const setup = () => {
  const fake = fakeHost();
  const { files, store } = memoryFiles();
  const tools = makeTools({ catalog, checkout: true, cwd: "/work", desk: Effect.succeed(DESK), files, host: Effect.succeed(fake.host) });
  return { fake, store, tools };
};

it.each([
  [{ checkout: other, workType: "scan" }, "opus", "high"],
  [{ checkout: drovr, workType: "work" }, "opus", "high"],
  [{ checkout: other, workType: "work" }, "sol", "medium"],
  [{ checkout: other, model: "sol", workType: "scan" }, "sol", "low"],
  [{ docs: { diff: "badass-courses/drovr" }, workType: "scan" }, "luna", "low"],
  [{ docs: { diff: "badass-courses/drovr" }, workType: "work" }, "sol", "medium"],
] as const)("submits and freezes %j as %s at %s", async (job, model, thinking) => {
  const { fake, tools } = setup();
  const out = await run(tools.peon_run({ ...job, brief }));
  expect(out.isError, out.text).toBe(false);
  const [submitted] = fake.runs.values();
  if (!submitted) {throw new Error("nothing submitted");}
  const frozen = Schema.decodeUnknownSync(Frozen)(submitted.report.docs[FROZEN_DOC]);
  expect(frozen.steps.work).toMatchObject({ profile: { model, thinking }, route: { specialist: { profile: { model, thinking } } } });
  const plan = decodeSubmission(JSON.parse(submitted.body));
  expect(plan).toMatchObject({ success: { defaults: { agent: { model, thinking } }, envelope: { maxThinking: thinking, models: [model] } } });
});

it.each([
  [{ checkout: other, model: "claude-opus-5-6", workType: "work" }, "coding boxes", 'model: "opus"'],
  [{ checkout: other, model: "luna", workType: "scan" }, "sol", "opus"],
  [{ checkout: drovr, model: "sol", workType: "work" }, 'model: "opus"', "drop model"],
  [{ checkout: drovr, docs: { subject: "diff" }, workType: "review" }, "pins", "sol"],
  [{ checkout: other, docs: { evidence: "diff" }, peon: "fix-ask@2" }, "pins", "gpt-6-luna"],
] as const)("refuses %j locally for a run and the second job of a swarm", async (job, reason, hint) => {
  const { fake, tools } = setup();
  const given = { ...job, brief };
  const single = await run(tools.peon_run(given));
  const swarm = await run(tools.peon_swarm({ jobs: [{ brief, workType: "scan" }, given] }));
  for (const out of [single, swarm]) {
    expect(out.isError, out.text).toBe(true);
    expect(out.text).toContain("ModelRefused");
    expect(out.text).toContain(reason);
    expect(out.text).toContain(hint);
  }
  expect(swarm.data).toMatchObject({ refused: [1] });
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
});

it.each([
  ...opusNames.map((model) => ({ model })),
  { checkout: drovr, model: "opus" },
  { checkout: drovr, model: "claude-opus-5-5" },
])("keeps %j in single and swarm submissions", async (selection) => {
  const { fake, tools } = setup();
  const given = { brief, ...selection, workType: "work" };
  const single = await run(tools.peon_run(given));
  const swarm = await run(tools.peon_swarm({ jobs: [given] }));
  for (const out of [single, swarm]) {expect(out.isError, out.text).toBe(false);}
  expect(fake.runs.size).toBe(2);
  const { model } = selection;
  for (const { body } of fake.runs.values()) {
    expect(decodeSubmission(JSON.parse(body))).toMatchObject({ success: { defaults: { agent: { model } }, envelope: { models: [model] } } });
  }
});

it.each(opusNames.slice(1))("keeps the bridge pin for %s and never falls back on checkout", (model) => {
  const route = resolveRoute(catalog.routing, "work");
  if (route instanceof RouteRefused) {throw route;}
  const profile = { model: `claude-bridge/${model}`, thinking: "max" as const };
  const routed = { ...route, route: { ...route.route, specialist: { profile } } };
  const options = { gatewayOnly: true, tool: "workflow_define" };
  const expected = { route: { specialist: { profile: { model, thinking: "xhigh" } } } };
  expect(selectModel(routed, null, options)).toMatchObject(expected);
  const workspace = { ...options, checkout: other };
  const blocked = model === "claude-opus-5-6";
  expect(selectModel(routed, null, workspace)).toMatchObject(blocked ? { tag: "ModelRefused" } : expected);
  const pin = { spec: { ...reviewTemplate.spec, profile: { model, thinking: "high" } } };
  expect(Schema.is(ThinkTemplate)(pin.spec)).toBe(true);
  expect(selectModel(null, pin, options)).toBeNull();
  const result = selectModel(null, pin, workspace);
  if (blocked) {expect(result).toMatchObject({ tag: "ModelRefused" });}
  else {expect(result).toBeNull();}
});

it("keeps Sol for a docs-only drovr review and a permitted checkout template", async () => {
  const { fake, tools } = setup();
  const review = { brief, docs: { subject: "badass-courses/drovr diff" }, workType: "review" };
  const swarm = await run(tools.peon_swarm({ jobs: [review, { ...review, checkout: other }] }));
  expect(swarm.isError, swarm.text).toBe(false);
  expect(fake.calls.submit).toHaveLength(2);
  for (const { body } of fake.runs.values()) {expect(decodeSubmission(JSON.parse(body))).toMatchObject({ success: { defaults: { agent: { model: "sol" } } } });}
});

it.each(["gpt-6.1-sol", "gpt-6.2-sol", "openai-codex/gpt-6.2-sol"])("defaults a drovr route on %s to Opus but never rewrites a template pin", (model) => {
  const route = resolveRoute(catalog.routing, "work");
  if (route instanceof RouteRefused) {throw route;}
  const options = { checkout: drovr, gatewayOnly: true, tool: "peon_run" };
  const routed = { ...route, route: { ...route.route, specialist: { profile: { model, thinking: "max" as const } } } };
  expect(selectModel(routed, null, options)).toMatchObject({ route: { specialist: { profile: { model: "opus", thinking: "xhigh" } } } });
  const pinned = { spec: { ...reviewTemplate.spec, profile: { model } } };
  expect(selectModel(null, pinned, options)).toMatchObject({ tag: "ModelRefused" });
});

it("accepts an Opus pin on drovr but refuses max rather than changing a template", () => {
  const options = { checkout: drovr, gatewayOnly: true, tool: "peon_run" };
  const high = { spec: { ...reviewTemplate.spec, profile: { model: "opus", thinking: "high" } } };
  const max = { spec: { ...reviewTemplate.spec, profile: { model: "opus", thinking: "max" } } };
  expect(selectModel(null, high, options)).toBeNull();
  expect(selectModel(null, max, options)).toMatchObject({ tag: "ModelRefused" });
});

it.each(opusNames)("freezes the %s override and envelope for both workflow formats", (model) => {
  const step = { id: "read", input: { text: brief }, kind: "peon", model, workType: "work" };
  const spec = { desk: DESK, id: "opus-plan", steps: [step], version: 1 };
  const profile = { model, thinking: "high" };
  const plan = { defaults: { agent: profile }, envelope: { maxThinking: "high" } };
  expect(defineWorkflow({ ...spec, schema: "peons.workflow.v1" }, catalog)).toMatchObject({ plan, steps: { read: { profile } } });
  expect(defineComposition({ ...spec, schema: "peons.workflow.v2", steps: [{ ...step, input: { docs: { evidence: { from: "input.evidence" } }, text: brief } }] }, catalog)).toMatchObject({ steps: [{ task: { seed: { frozen: { steps: { work: { profile } } }, plan } } }] });
});

// Neither workflow format can mount a checkout. Never silently run a checkout step as a think.
it.each(opusNames)("rejects a checkout field on a %s workflow step", (model) => {
  const step = { checkout: other, id: "read", input: { text: brief }, kind: "peon", model, workType: "work" };
  const spec = { desk: DESK, id: "opus-plan", steps: [step], version: 1 };
  for (const result of [defineWorkflow({ ...spec, schema: "peons.workflow.v1" }, catalog), defineComposition({ ...spec, schema: "peons.workflow.v2" }, catalog)]) {
    expect(result).toBeInstanceOf(Prompt);
    if (result instanceof Prompt) {expect(result.why).toContain("checkout");}
  }
});

// The pre-change defaults never entered identity, even when the compiled plan ran Sol.
const job = { brief, checkout: drovr, workType: "work" };
const content = { base: null, checkout: drovr, input: { docs: {}, kind: "brief", text: brief }, scope: [], target: { kind: "work-type", workType: "work" } };
const digest = sha256(canonical(content));
const seedOldRun = async (runId: string, model = "sol") => {
  const fixture = setup();
  const request = Schema.decodeUnknownSync(PeonRequest)({ ...content, desk: DESK, runId, schema: "peons.request.v1" });
  const route = resolveRoute(catalog.routing, "work");
  if (route instanceof RouteRefused) {throw route;}
  const resolved = { ...route, route: { ...route.route, specialist: { profile: { model, thinking: "medium" as const } } } };
  const old = compileRun(request, resolved, null);
  if (old instanceof Prompt) {throw old;}
  const report = await run(fixture.fake.host.submit(old.runId, old.plan, old.docs).pipe(Effect.orDie));
  fixture.fake.patch(old.runId, { docs: { ...report.docs, artifact: "old result" }, status: "done" });
  return fixture;
};

it.each([
  ["off", "high"], ["minimal", "high"], ["low", "high"], ["medium", "high"],
  ["high", "high"], ["xhigh", "xhigh"], ["max", "xhigh"],
] as const)("settles Opus routes at %s → %s without moving Sol", (thinking, expected) => {
  const route = resolveRoute(catalog.routing, "work");
  if (route instanceof RouteRefused) {throw route;}
  for (const model of [...opusNames, "claude-bridge/claude-opus-5-5", "claude-bridge/claude-opus-5-6", "sol"]) {
    const routed = { ...route, route: { ...route.route, specialist: { profile: { model, thinking } } } };
    const options = { tool: "workflow_define" };
    expect(selectModel(routed, null, options)).toMatchObject({ route: { specialist: { profile: { model, thinking: model === "sol" ? thinking : expected } } } });
    expect(selectModel(routed, reviewTemplate, options)).toBe(routed);
  }
});

it("returns the old Sol record under the same auto id and allows status and read", async () => {
  const runId = `auto-${digest.slice(0, 24)}`;
  const { fake, tools } = await seedOldRun(runId);
  const again = await run(tools.peon_run(job));
  const status = await run(tools.peon_status({ runId }));
  for (const out of [again, status]) {expect(out.data).toMatchObject({ result: { profile: { model: "sol" }, runId, type: "peon.done" } });}
  const read = await run(tools.peon_read({ runId }));
  expect(read.text).toContain("old result");
  expect(fake.calls.submit).toHaveLength(1);
});

it("keeps the original Opus medium receipt on auto-id retry", async () => {
  const runId = `auto-${digest.slice(0, 24)}`;
  const { fake, tools } = await seedOldRun(runId, "opus");
  const again = await run(tools.peon_run(job));
  expect(again.data).toMatchObject({ result: { profile: { model: "opus", thinking: "medium" }, runId, type: "peon.done" } });
  expect(again.text).toContain("opus medium");
  const status = await run(tools.peon_status({ runId }));
  expect(status.data).toMatchObject({ result: { profile: { model: "opus", thinking: "medium" } } });
  expect(fake.calls.submit).toHaveLength(1);
});

it("matches the pre-change swarm id and stored job digest without resubmitting", async () => {
  const swarmId = `swarm-${sha256(canonical([job])).slice(0, 16)}`;
  const runId = `${swarmId}-0`;
  const { fake, store, tools } = await seedOldRun(runId, "opus");
  store.set(`/work/.peons/swarms/${swarmId}.json`, JSON.stringify({ jobs: [{ digest, runId }], schema: "peons.swarm.v2", swarmId }));
  const again = await run(tools.peon_swarm({ jobs: [job] }));
  expect(again.data).toMatchObject({ results: [{ profile: { model: "opus", thinking: "medium" }, runId, type: "peon.done" }], swarmId });
  expect(fake.calls.submit).toHaveLength(1);
});
