import { Effect, Schema } from "effect";
import { expect, it } from "vitest";

import { decodeToolParams } from "../extensions/pi/tool-params.ts";
import { sha256 } from "../src/compile.ts";
import { DESK, fakeHost, memoryFiles, mischiefRunId, run, toolsWith } from "./support.ts";

it("peon_status accepts either id when the other is blank, but not two ids", async () => {
  const tools = toolsWith(fakeHost().host);
  expect(await run(tools.peon_swarm({ briefs: ["Scan."], swarmId: "batch", workType: "scan" }))).toMatchObject({ isError: false });
  expect(await run(tools.peon_status({ runId: "batch-0", swarmId: "" }))).toMatchObject({ data: { run: { status: "running" } }, isError: false });
  expect(await run(tools.peon_status({ runId: " \t", swarmId: "batch" }))).toMatchObject({ data: { swarmId: "batch" }, isError: false });
  expect(await run(tools.peon_status({ runId: "batch-0", swarmId: "batch" }))).toMatchObject({ data: { tag: "ParamsRefused" }, isError: true });
});

it("preserves a blank required by an applicable union arm instead of falling through", () => {
  const input = Schema.Union([
    Schema.Struct({ action: Schema.Literal("read"), id: Schema.String.check(Schema.isMinLength(1)) }),
    Schema.Struct({ action: Schema.String }),
  ]);
  const decode = Schema.decodeUnknownOption(input, { onExcessProperty: "error" });
  expect(decode({ action: "read" })._tag).toBe("Some");
  expect(decodeToolParams(input, { action: "read", id: "" })._tag).toBe("Failure");
});

it("keeps the optional id when the original strict union already decodes", () => {
  const action = Schema.Literal("read");
  const input = Schema.Union([
    Schema.Struct({ action }),
    Schema.Struct({ action, id: Schema.optionalKey(Schema.String) }),
  ]);
  const raw = { action: "read", id: "" };
  expect(decodeToolParams(input, raw)).toMatchObject({ _tag: "Success", success: raw });
});

it("peon_read defaults a blank doc name to the frozen output and still requires runId", async () => {
  const fake = fakeHost();
  const tools = toolsWith(fake.host);
  const runId = "scan";
  await run(tools.peon_run({ brief: "Scan.", runId, workType: "scan" }));
  const id = mischiefRunId(DESK, runId);
  fake.patch(id, { docs: { ...fake.runs.get(id)?.report.docs, artifact: "output" }, status: "done" });
  expect(await run(tools.peon_read({ doc: "", runId }))).toMatchObject({ data: { doc: "artifact" }, isError: false });
  expect(await run(tools.peon_read({ runId: "" }))).toMatchObject({ data: { tag: "ParamsRefused" }, isError: true });
  expect(await run(tools.peon_read({ runId, typo: "" }))).toMatchObject({ data: { tag: "ParamsRefused" }, isError: true });
});

it("peon_verify ignores blank commit and run ids when checking a file", async () => {
  const { files } = memoryFiles();
  const tools = toolsWith(fakeHost().host, files);
  await Effect.runPromise(files.write("/work/receipt", "output"));
  const input = { path: "receipt", runId: "", sha256: sha256("output") };
  expect(await run(tools.peon_verify({ ...input, commit: "" }))).toMatchObject({ isError: false });
  expect(await run(tools.peon_verify({ ...input, commit: "abc" }))).toMatchObject({ data: { tag: "VerifyRefused" }, isError: true });
});

it("peon_run drops blank alternatives without changing the event payload", async () => {
  const tools = toolsWith(fakeHost().host);
  const input = { event: { data: { brief: "", runId: "  " }, name: "repo/changed" }, workType: "scan" };
  const explicit = await run(tools.peon_run(input));
  expect(explicit.isError, explicit.text).toBe(false);
  expect(await run(tools.peon_run({ ...input, brief: "", model: "", peon: "", runId: "" }))).toEqual(explicit);
  expect(await run(tools.peon_run({ ...input, event: { ...input.event, data: {} } }))).not.toEqual(explicit);
});

it("peon_swarm drops blank targets and run IDs in shared defaults and jobs", async () => {
  const tools = toolsWith(fakeHost().host);
  const result = await run(tools.peon_swarm({ briefs: ["Find uses."], jobs: [{ brief: "Read definitions.", peon: "", runId: "", workType: "" }], peon: "", swarmId: "mixed-inputs", workType: "scan" }));
  expect(result).toMatchObject({ data: { runIds: ["mixed-inputs-0", "mixed-inputs-1"] }, isError: false });
});

it("workflow_run treats a blank runId and brief as absent for a v2 event", async () => {
  const tools = toolsWith(fakeHost().host);
  const made = await run(tools.workflow_define({ workflow: {
    desk: DESK, id: "event-flow", schema: "peons.workflow.v2",
    steps: [{ id: "scan", input: { docs: {}, text: "Scan." }, kind: "peon", workType: "scan" }], version: 1,
  } }));
  expect(made.isError, made.text).toBe(false);
  const { path } = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }))(made.data);
  const started = await run(tools.workflow_run({ brief: "", event: { data: {}, name: "repo/changed" }, runId: "", workflow: path }));
  expect(started).toMatchObject({ data: { status: "running" }, isError: false });
});
