import { Effect } from "effect";
import { expect, it } from "vitest";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import { HostFailure } from "../extensions/pi/host.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import { canonical, decodeSubmission, mischiefRunId, sha256 } from "../src/compile.ts";
import { watchModel } from "../upstream-watch/peons.ts";
import { DESK, ROOT, fakeHost, memoryFiles, run } from "./support.ts";

const catalog = await Effect.runPromise(loadCatalog(ROOT));
const fixture = () => {
  const fake = fakeHost();
  const deps = { catalog, cwd: "/work", desk: Effect.succeed(DESK), files: memoryFiles().files, host: Effect.succeed(fake.host) };
  return { deps, fake, tools: makeTools(deps) };
};
const brief = "Check this";
const workflow = (template: string, doc: string) => ({ workflow: { desk: DESK, id: "check", schema: "peons.workflow.v1", steps: [{ id: "check", input: { docs: { [doc]: "input" }, text: brief }, kind: "peon", template }], version: 1 } });

for (const [workType, name, doc] of [["review", "change-review", "subject"], ["investigation", "investigation", "evidence"]] as const) {
  const input = { brief, docs: { [doc]: "diff" } };
  const peon = `${name}@1`;
  it.each([{ workType }, { peon: `${name}@2` }])("submits %j on Opus high", async (target) => {
    const { fake, tools } = fixture();
    const out = await run(tools.peon_run({ ...input, ...target }));
    expect(out.isError, out.text).toBe(false);
    const [entry] = fake.runs.values();
    if (entry === undefined) {throw new Error("no submission");}
    expect(decodeSubmission(JSON.parse(entry.body))).toMatchObject({ success: { defaults: { agent: { model: "opus", thinking: "high" } }, envelope: { maxThinking: "high", models: ["opus"] } } });
  });

  it(`refuses retired ${peon} locally across all tools`, async () => {
    const { fake, tools } = fixture();
    const task = { ...input, peon };
    const definition = workflow(peon, doc);
    const step = { id: "check", input: { docs: { [doc]: { from: "input" } }, text: brief }, kind: "peon", template: peon };
    const composition = { workflow: { ...definition.workflow, schema: "peons.workflow.v2", steps: [step] } };
    const outputs = [
      await run(tools.peon_run(task)),
      await run(tools.peon_swarm({ jobs: [{ brief, workType: "work" }, { ...task, runId: "old" }] })),
      await run(tools.workflow_define(definition)),
      await run(tools.workflow_define(composition)),
    ];
    for (const out of outputs) {
      expect(out.isError, out.text).toBe(true);
      expect(out.text).toContain(`${name}@2`);
    }
    expect(fake.calls).toEqual(fakeHost().calls);
  });
}

const runId = "previous";
const job = { brief, docs: { subject: "diff" }, peon: "change-review@1", runId };
it("inspects a retired explicit ID once and never submits or masks host failure", async () => {
  const { deps, fake, tools } = fixture();
  const missing = await run(tools.peon_run(job));
  expect(missing.isError).toBe(true);
  expect(missing.text).toContain('peon: "change-review@2"');
  expect(fake.calls.inspect).toEqual([mischiefRunId(DESK, runId)]);
  expect(fake.calls.submit).toEqual([]);
  const offline = makeTools({ ...deps, host: Effect.succeed({ ...fake.host, inspect: () => Effect.fail(new HostFailure({ message: "offline" })) }) });
  const failure = await run(offline.peon_run(job));
  expect(failure.text).toContain("offline");
});

it("reads, verifies and replays a stored retired verdict and runs its frozen workflow", async () => {
  const { deps, fake, tools } = fixture();
  const old = makeTools({ ...deps, catalog: { ...catalog, think: catalog.think.map(({ replacedBy: _old, ...loaded }) => loaded) } });
  await run(old.peon_run(job));
  const id = mischiefRunId(DESK, runId);
  const review = canonical({ blockers: [], checked: ["diff"], findings: [], schema: "peons.verdict.change-review.v1", unverified: [], verdict: "approve" });
  fake.patch(id, { docs: { ...fake.runs.get(id)?.report.docs, review }, status: "done" });
  const inspections = fake.calls.inspect.length;
  const replay = await run(tools.peon_run(job));
  expect(fake.calls.inspect).toHaveLength(inspections + 1);
  expect(fake.calls.submit).toEqual([id]);
  for (const out of [replay, await run(tools.peon_status({ runId }))]) {
    expect(out.data).toMatchObject({ result: { profile: { model: "sol" }, template: { version: 1 }, type: "peon.done" } });
  }
  expect(await run(tools.peon_read({ runId }))).toMatchObject({ data: { sha256: sha256(review) }, isError: false });
  expect(await run(tools.peon_verify({ runId, sha256: sha256(review) }))).toMatchObject({ isError: false });
  const defined = await run(old.workflow_define(workflow(job.peon, "subject")));
  expect(defined.isError).toBe(false);
  const frozen = await run(tools.workflow_run({ brief, runId: "frozen", workflow: ".peons/workflows/check/v1.json" }));
  expect(frozen.isError, frozen.text).toBe(false);
  expect(frozen.data).toMatchObject({ result: { profile: { model: "sol" } } });
});

it("defaults upstream watch to Opus and rejects unknown overrides", () => {
  expect(watchModel()).toBe("opus");
  expect(watchModel("opus")).toBe("opus");
  expect(watchModel("sol")).toBe("sol");
  for (const value of ["", "luna", "typo"]) {expect(() => watchModel(value)).toThrow(/UPSTREAM_WATCH_MODEL/u);}
});
