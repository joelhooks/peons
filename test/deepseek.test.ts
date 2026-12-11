import { Effect, Schema } from "effect";
import { expect, it } from "vitest";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import { FROZEN_DOC, Frozen, Prompt, decodeSubmission } from "../src/compile.ts";
import { defineWorkflow } from "../src/workflow.ts";
import { defineComposition } from "../src/workflow-v2.ts";
import { DESK, ROOT, fakeHost, memoryFiles, run } from "./support.ts";

const setup = async (checkout = false) => {
  const catalog = await run(loadCatalog(ROOT).pipe(Effect.orDie));
  const fake = fakeHost();
  const tools = makeTools({ catalog, checkout, cwd: "/work", desk: Effect.succeed(DESK), files: memoryFiles().files, host: Effect.succeed(fake.host) });
  return { catalog, fake, tools };
};

const evidence = { brief: "List callers from the evidence.", docs: { source: "const caller = () => target();" } };

it.each([
  { job: { model: "deepseek", workType: "research" }, model: "deepseek", thinking: "low" },
  { job: { workType: "skim" }, model: "deepseek", thinking: "low" },
  { job: { model: "luna", workType: "research" }, model: "luna", thinking: "medium" },
  { job: { model: "sol", workType: "research" }, model: "sol", thinking: "medium" },
  { job: { model: "opus", workType: "research" }, model: "opus", thinking: "medium" },
])("submits $job as $model at $thinking and freezes the submitted profile", async ({ job, model, thinking }) => {
  const { fake, tools } = await setup();
  const out = await run(tools.peon_run({ ...evidence, ...job }));
  expect(out.isError, out.text).toBe(false);
  const [submitted] = fake.runs.values();
  if (submitted === undefined) {throw new Error("No plan was submitted");}
  const plan = decodeSubmission(JSON.parse(submitted.body));
  expect(plan._tag).toBe("Success");
  if (plan._tag !== "Success") {throw plan.failure;}
  expect(plan.success.defaults.agent).toEqual({ model, thinking });
  expect(plan.success.envelope.models).toEqual([model]);
  expect(plan.success.machine.states.work).toMatchObject({ meta: { step: { agent: { model, thinking }, kind: "think" } } });
  const frozen = Schema.decodeUnknownSync(Frozen)(submitted.report.docs[FROZEN_DOC]);
  expect(frozen.steps.work?.profile).toEqual({ model, thinking });
  expect(frozen.steps.work?.route?.specialist).toEqual({ profile: { model, thinking } });
  if (model === "deepseek") {
    const fullAliasPlan = submitted.body.replaceAll('"deepseek"', '"deepseek-v4.1-flash"');
    expect(decodeSubmission(JSON.parse(fullAliasPlan))._tag).toBe("Success");
  }
});

it.each([
  { peon: "change-review@1" },
  { peon: "dead-code-judge@1" },
  { workType: "review" },
  { workType: "investigation_review" },
  { workType: "bugfix" },
])("refuses DeepSeek on %j before any host contact", async (target) => {
  const { fake, tools } = await setup();
  const out = await run(tools.peon_run({ ...evidence, ...target, model: "deepseek" }));
  expect(out.data).toMatchObject({ result: { tag: "ModelRefused", type: "peon.refused" } });
  expect(out.text).toContain("call peon_run");
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
});

it.each([false, true])("refuses DeepSeek checkout even with workspace flag %s", async (enabled) => {
  const { fake, tools } = await setup(enabled);
  const out = await run(tools.peon_run({ ...evidence, checkout: { repo: "example/project", sha: "a".repeat(40) }, workType: "skim" }));
  expect(out.data).toMatchObject({ result: { tag: "ModelRefused" } });
  expect(out.text).toContain("no workspace path");
  expect(out.text).toContain("pass the source evidence in docs");
  expect(fake.calls.inspect).toEqual([]);
  expect(fake.calls.submit).toEqual([]);
});

it("accepts a shared DeepSeek override but never starts a swarm containing a refused review", async () => {
  const { fake, tools } = await setup();
  const refused = await run(tools.peon_swarm({ briefs: ["List callers."], jobs: [{ brief: "Review.", workType: "review" }], model: "deepseek" }));
  expect(refused.text).toContain("ModelRefused");
  expect(fake.calls.submit).toEqual([]);

  const started = await run(tools.peon_swarm({ briefs: Array.from({ length: 50 }, (_, i) => `List callers in slice ${i}.`), docs: evidence.docs, model: "deepseek" }));
  expect(started.isError, started.text).toBe(false);
  expect(fake.calls.submit).toHaveLength(50);
  for (const { report } of fake.runs.values()) {
    expect(Schema.decodeUnknownSync(Frozen)(report.docs[FROZEN_DOC]).steps.work?.profile).toEqual({ model: "deepseek", thinking: "low" });
  }
});

it("applies the same DeepSeek policy when freezing v1 steps and v2 leaves", async () => {
  const { catalog } = await setup();
  const v1 = { desk: DESK, id: "skim-v1", schema: "peons.workflow.v1", version: 1 };
  const v2 = { desk: DESK, id: "skim-v2", schema: "peons.workflow.v2", version: 1 };
  const step = { id: "read", input: { from: ["input"], text: "Find callers." }, kind: "peon" };
  const leaf = { ...step, input: { docs: { evidence: { from: "input.evidence" } }, text: step.input.text } };
  const route = defineWorkflow({ ...v1, steps: [{ ...step, workType: "skim" }] }, catalog);
  if (route instanceof Prompt) {throw route;}
  expect(route.steps.read?.profile).toEqual({ model: "deepseek", thinking: "low" });
  expect(route.plan.defaults.agent).toEqual(route.steps.read?.profile);

  const override = defineComposition({ ...v2, steps: [{ id: leaf.id, kind: "map", over: { from: "input.batches" }, task: { input: { docs: { evidence: { from: "batch" } }, text: step.input.text }, kind: "peon", model: "deepseek", workType: "research" } }] }, catalog);
  if (override instanceof Prompt) {throw override;}
  expect(override.steps[0]).toMatchObject({ task: { seed: { frozen: { steps: { work: { profile: { model: "deepseek", thinking: "low" } } } }, plan: { defaults: { agent: { model: "deepseek", thinking: "low" } } } } } });

  const v1Refused = defineWorkflow({ ...v1, steps: [{ ...step, model: "deepseek", workType: "review" }] }, catalog);
  const v2Refused = defineComposition({ ...v2, steps: [{ ...leaf, model: "deepseek", template: "change-review@1" }] }, catalog);
  for (const refused of [v1Refused, v2Refused]) {
    if (!(refused instanceof Prompt)) {throw new Error("DeepSeek was accepted for a judge");}
    expect(refused.tag).toBe("ModelRefused");
    expect(refused.fix).toContain("call workflow_define");
  }
});

it("refuses a skim route pointed at a judge template and a review route pointed at DeepSeek", async () => {
  const { catalog, fake } = await setup();
  const { review, skim } = catalog.routing.routes;
  if (review === undefined || skim === undefined) {throw new Error("Missing review or skim route in the live catalog");}
  const routing = { ...catalog.routing, routes: { ...catalog.routing.routes, review: skim, skim: review } };
  const tools = makeTools({ catalog: { ...catalog, routing }, cwd: "/work", desk: Effect.succeed(DESK), files: memoryFiles().files, host: Effect.succeed(fake.host) });
  const outcomes = await Promise.all(["skim", "review"].map(async (workType) => await run(tools.peon_run({ ...evidence, workType }))));
  for (const out of outcomes) {
    expect(out.data).toMatchObject({ result: { tag: "ModelRefused" } });
  }
  expect(fake.calls.submit).toEqual([]);
});
