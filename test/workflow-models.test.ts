import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import { GATEWAY_MODELS, Prompt, canonical, findThink, sha256 } from "../src/compile.ts";
import { RouteRefused, resolveRoute } from "../src/routing.ts";
import type { MischiefSubmission } from "../src/compile.ts";
import { OPUS_MODELS } from "../src/think-template.ts";
import { defineWorkflow } from "../src/workflow.ts";
import { defineComposition } from "../src/workflow-v2.ts";
import { DESK, ROOT, catalog } from "./support.ts";

const routes = [
  ["openai-codex/gpt-6-luna", "luna"],
  ["openai-codex/gpt-6.2-sol", "sol"],
  ["claude-bridge/claude-opus-5-6", "claude-opus-5-6"],
] as const;
const variants = ["v1", "v2", "map"] as const;
const definition = (variant: typeof variants[number], model?: string) => {
  const task = { input: variant === "v1" ? { from: ["input"], text: "Read it." } : { docs: {}, text: "Read it." }, kind: "peon", ...(model === undefined ? {} : { model }), workType: "scan" };
  return { desk: DESK, id: "models", schema: variant === "v1" ? "peons.workflow.v1" : "peons.workflow.v2", steps: [variant === "map" ? { id: "word", kind: "map", over: { from: "input.batches" }, task } : { id: "word", ...task }], version: 1 };
};
const checkPlan = (plan: MischiefSubmission, model: string) => {
  expect(plan.defaults?.agent?.model).toBe(model);
  expect(plan.envelope.models).toEqual([model]);
  const thinks = Object.values(plan.machine.states).flatMap((state) => "meta" in state && state.meta !== undefined && "step" in state.meta && state.meta.step.kind === "think" ? [state.meta.step] : []);
  expect(thinks.length).toBeGreaterThan(0);
  for (const think of thinks) {expect(think.agent?.model).toBe(model);}
};

describe("workflow gateway models", () => {
  for (const variant of variants) {
    it.each(routes)(`${variant} translates %s in the plan and frozen profile`, (long, short) => {
      const {scan} = catalog.routing.routes;
      if (scan === undefined) {throw new Error("Missing scan route");}
      const deps = { ...catalog, routing: { ...catalog.routing, routes: { ...catalog.routing.routes, scan: { ...scan, specialist: { profile: { model: long, thinking: "low" as const } } } } } };
      if (variant === "v1") {
        const defined = defineWorkflow(definition(variant), deps);
        if (defined instanceof Prompt) {throw defined;}
        checkPlan(defined.plan, short);
        expect(defined.steps.word?.profile.model).toBe(short);
      } else {
        const defined = defineComposition(definition(variant), deps);
        if (defined instanceof Prompt) {throw defined;}
        const [step] = defined.steps;
        if (step.kind === "gather") {throw new Error("Expected task");}
        checkPlan(step.task.seed.plan, short);
        expect(Object.values(step.task.seed.frozen.steps).map(({ profile }) => profile.model)).toEqual([short]);
      }
    });

    it(`${variant} keeps an explicit model's plan unchanged`, () => {
      const defined = variant === "v1" ? defineWorkflow(definition(variant, "sol"), catalog) : defineComposition(definition(variant, "sol"), catalog);
      if (defined instanceof Prompt) {throw defined;}
      // Plan hashes captured on c0825d5 before changing selectModel.
      if (defined.schema === "peons.workflow-plan.v1") {
        checkPlan(defined.plan, "sol");
        expect(sha256(canonical(defined.plan))).toBe("790424b2b3e8673689354449df259b4b23a12228f7c97abbe60ca89f56751034");
      }
      else {
        const [step] = defined.steps;
        if (step.kind === "gather") {throw new Error("Expected task");}
        checkPlan(step.task.seed.plan, "sol");
        expect(sha256(canonical(step.task.seed.plan))).toBe("7e30a69c9a09b9ec1e62632d12f8a9bf64b75d61d223d7e8c0274b90465a1f48");
      }
    });

    it(`${variant} refuses an unserved route at definition time`, () => {
      const {scan} = catalog.routing.routes;
      if (scan === undefined) {throw new Error("Missing scan route");}
      const deps = { ...catalog, routing: { ...catalog.routing, routes: { ...catalog.routing.routes, scan: { ...scan, specialist: { profile: { model: "other/unserved", thinking: "low" as const } } } } } };
      const defined = variant === "v1" ? defineWorkflow(definition(variant), deps) : defineComposition(definition(variant), deps);
      expect(defined).toBeInstanceOf(Prompt);
      if (!(defined instanceof Prompt)) {throw new Error("Expected refusal");}
      expect(defined.tag).toBe("ModelRefused");
      expect(defined.why).toContain("other/unserved, which Mischief's gateway does not serve");
      expect(defined.fix).toContain('model: "sol"');
    });
  }

  it("real routes use served models without Sol and runnable judges use Opus", async () => {
    const real = await Effect.runPromise(loadCatalog(ROOT));
    for (const { spec, replacedBy } of real.think) {
      if (spec.kind === "judge" && replacedBy === undefined) {
        expect(OPUS_MODELS, spec.template).toContain(spec.profile.model);
        expect(real.entries).toContainEqual(expect.objectContaining({ kind: "judge", model: spec.profile.model, template: spec.template, version: spec.version }));
      }
    }
    for (const workType of Object.keys(real.routing.scheme.concepts)) {
      const raw = definition("v1");
      const route = resolveRoute(real.routing, workType);
      if (route instanceof RouteRefused) {throw route;}
      const template = "peon" in route.route.specialist ? findThink(real.think, route.route.specialist.peon) : null;
      if (template === undefined) {throw new Error(`Missing template for ${workType}`);}
      const input = template === null ? { from: ["input"], text: "Read it." } : { docs: Object.fromEntries(template.spec.inputs.map(({ doc }) => [doc, "input"])), text: "Read it." };
      const defined = defineWorkflow({ ...raw, steps: [{ id: "word", input, kind: "peon", workType }] }, real);
      expect(defined, `${workType}: ${defined instanceof Prompt ? defined.message : ""}`).not.toBeInstanceOf(Prompt);
      if (defined instanceof Prompt) {throw defined;}
      const models = [defined.plan.defaults?.agent?.model, ...defined.plan.envelope.models, ...Object.values(defined.steps).map(({ profile }) => profile.model), ...Object.values(defined.plan.machine.states).flatMap((state) => "meta" in state && state.meta !== undefined && "step" in state.meta && state.meta.step.kind === "think" ? [state.meta.step.agent?.model] : [])];
      for (const model of models) {
        expect(GATEWAY_MODELS, workType).toContain(model);
        expect(model, workType).not.toMatch(/sol/iu);
        if (workType === "review" || workType === "investigation") {expect(model).toBe("opus");}
      }
    }
  });

  it("deduplicates routes that translate to the same worker model", () => {
    const raw = definition("v1");
    const defined = defineWorkflow({ ...raw, steps: [raw.steps[0], { id: "second", input: { text: "Read again." }, kind: "peon", model: "luna", workType: "scan" }] }, catalog);
    if (defined instanceof Prompt) {throw defined;}
    expect(defined.plan.envelope.models).toEqual(["luna"]);
  });
});
