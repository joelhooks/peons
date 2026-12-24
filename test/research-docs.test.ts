// Mischief withholds research tools from any run submitted with docs. So a research run must arrive with
// none, its frozen record must still read back, and no other run may be promised the tools.
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { loadCatalog } from "../extensions/pi/catalog.ts";
import type { Reporter } from "../extensions/pi/fleet-issue.ts";
import { HostFailure } from "../extensions/pi/host.ts";
import type { RunHostPort } from "../extensions/pi/host.ts";
import { leasedSigner, liveRunHost } from "../extensions/pi/live-host.ts";
import { makeTools } from "../extensions/pi/tools.ts";
import { FROZEN_DOC, Prompt, canonical, checkSubmission, compileRun, docRefs, frozenInGoal, isCompound, isFinal, mischiefRunId, sha256 } from "../src/compile.ts";
import type { MischiefSubmission } from "../src/compile.ts";
import { PeonRequest, RESEARCH_TOOLS } from "../src/contract.ts";
import type { LoadedTemplate } from "../src/think-template.ts";
import { DESK, ROOT, askTemplate, bodyText, fakeHost, jsonResponse, memoryFiles, run, urlText } from "./support.ts";
import type { FakeHost } from "./support.ts";

const catalog = await Effect.runPromise(loadCatalog(ROOT));
const BRIEF = "Which runtimes ship the fetch API? $& $1 stay as typed.";
const job = { brief: BRIEF, runId: "research-1", workType: "research" };
const ID = mischiefRunId(DESK, job.runId);

interface Submission { readonly docs: Readonly<Record<string, Schema.Json>>; readonly plan: MischiefSubmission; readonly runId: string }

const setup = ({ change, fake = fakeHost(), peonTools = "on", reporter, store = memoryFiles() }: {
  readonly change?: (host: RunHostPort) => RunHostPort;
  readonly fake?: FakeHost;
  readonly peonTools?: "on" | "off";
  readonly reporter?: Reporter;
  readonly store?: ReturnType<typeof memoryFiles>;
} = {}) => {
  const submissions: Submission[] = [];
  const recording: RunHostPort = { ...fake.host, submit: (runId, plan, docs) => {
    submissions.push({ docs, plan, runId });
    return fake.host.submit(runId, plan, docs);
  } };
  const host = change === undefined ? recording : change(recording);
  const tools = makeTools({ catalog, checkout: true, cwd: "/work", desk: Effect.succeed(DESK), files: store.files, host: Effect.succeed(host), peonTools, ...(reporter === undefined ? {} : { reporter }) });
  return { fake, store, submissions, tools };
};

const thinksOf = ({ plan }: Submission) => Object.values(plan.machine.states).flatMap((node) => isFinal(node) || isCompound(node) || node.meta.step.kind !== "think" ? [] : [node.meta.step]);

const only = (submissions: readonly Submission[]): Submission & { readonly prompt: string; readonly granted: readonly string[] } => {
  const [submission, ...rest] = submissions;
  if (submission === undefined || rest.length > 0) {throw new Error(`expected one submission, got ${submissions.length}`);}
  const thinks = thinksOf(submission);
  return { ...submission, granted: thinks.flatMap(({ agent }) => agent?.tools ?? []), prompt: thinks.map((step) => step.prompt).join("\n") };
};

// What Mischief's interpolate does to a prompt before the model reads it.
const filled = ({ docs, prompt }: { readonly docs: Submission["docs"]; readonly prompt: string }) =>
  prompt.replaceAll(/\{\{docs\.(?<name>[a-z][a-z0-9_-]{0,63})\}\}/gu, (whole, name: string) => typeof docs[name] === "string" ? docs[name] : whole);

const finish = (fake: FakeHost, runId = ID) => {
  fake.patch(runId, { docs: { ...fake.runs.get(runId)?.report.docs, artifact: "the findings" }, status: "done", value: "done" });
};

const setGoal = (fake: FakeHost, edit: (goal: string) => string | null) => {
  const stored = fake.runs.get(ID);
  if (stored === undefined) {throw new Error("no stored run");}
  const { goal, ...plan } = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(stored.body));
  const next = edit(typeof goal === "string" ? goal : "");
  stored.body = canonical(next === null ? plan : { ...plan, goal: next });
};

const readers = (tools: ReturnType<typeof setup>["tools"]) => ({
  read: tools.peon_read({ runId: job.runId }),
  status: tools.peon_status({ runId: job.runId }),
  verify: tools.peon_verify({ runId: job.runId }),
});

const liveHost = async (answer: (url: string) => Promise<Response>) => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { crv, d, kty, x, y } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const key = { crv, d, kty, x, y };
  const seen: { body: string; url: string }[] = [];
  const host = liveRunHost({
    audience: "aud", endpoint: "http://m.example/",
    fetch: async (url, init) => {
      seen.push({ body: bodyText(init), url: urlText(url) });
      return await answer(urlText(url));
    },
    signer: leasedSigner("fixture", () => Effect.succeed(JSON.stringify({ agreement: key, did: "did:web:agent-graph.desk.example", signing: key }))),
  });
  return { host, seen };
};

describe("a research run", () => {
  it("submits no docs, keeps its tools, and gives the model the words it read before", async () => {
    const { submissions, tools } = setup();
    const out = await run(tools.peon_run(job));
    expect(out.isError, out.text).toBe(false);
    expect(out.data).toMatchObject({ result: { runId: job.runId, status: "running" } });
    expect(out.text).not.toContain("Research tools:");
    const sent = only(submissions);
    expect(sent.docs).toEqual({});
    expect(sent.granted).toEqual([...RESEARCH_TOOLS]);
    expect(sent.prompt).toContain(`<doc name="peon-input">\n${BRIEF}\n</doc>`);
    expect(docRefs(sent.prompt)).toEqual([]);
    expect(checkSubmission(sent.plan, [])).toEqual([]);

    const before = setup({ peonTools: "off" });
    await run(before.tools.peon_run(job));
    const old = only(before.submissions);
    expect(Object.keys(old.docs)).toEqual([FROZEN_DOC, "peon-input"]);
    const live = /\n\nYou may use these read-only tools[^\n]*/u;
    expect(sent.prompt).toMatch(live);
    expect(sent.prompt.replace(live, "")).toBe(filled(old));
  });

  it("keeps the frozen record in the goal, under the human line, and out of every prompt", async () => {
    const { submissions, tools } = setup();
    await run(tools.peon_run(job));
    const { plan, prompt } = only(submissions);
    const [line, record, ...rest] = (plan.goal ?? "").split("\n");
    expect(line).toBe(`peon research (route table v${catalog.routing.version}) for ${DESK}`);
    expect(rest).toEqual([]);
    expect(JSON.parse(record ?? "")).toMatchObject({ desk: DESK, runId: job.runId, schema: "peons.frozen.v1", writes: "artifact" });
    expect(record).toBe(canonical(JSON.parse(record ?? "")));
    expect(prompt).not.toContain("peons.frozen");
    expect(prompt).not.toContain(record);
  });

  // Mischief checks this same file. Refresh it with: pnpm exec vitest run test/research-docs.test.ts -u
  it("matches the submission fixture Mischief shares", async () => {
    const { submissions, tools } = setup();
    await run(tools.peon_run({ brief: "Find the current stable Node.js release and cite its release notes.", runId: "research-fixture", workType: "research" }));
    const [{ docs, plan, runId } = { docs: null, plan: null, runId: null }] = submissions;
    await expect(`${JSON.stringify({ docs, plan, runId }, null, 2)}\n`).toMatchFileSnapshot("fixtures/research-submission.json");
  });

  it("covers explicit tools on another profile, and every brief in a swarm", async () => {
    const { submissions, tools } = setup();
    const one = await run(tools.peon_run({ ...job, docs: {}, model: "sol", tools: ["web_fetch"], workType: "bugfix" }));
    expect(one.isError, one.text).toBe(false);
    expect(only(submissions)).toMatchObject({ docs: {}, granted: ["web_fetch"] });
    const swarm = await run(tools.peon_swarm({ briefs: ["one", "two"] }));
    expect(swarm.isError, swarm.text).toBe(false);
    expect(submissions).toHaveLength(3);
    expect(submissions.every(({ docs }) => Object.keys(docs).length === 0)).toBe(true);
  });
});

describe("a run Mischief would withhold tools from", () => {
  const event = { event: { data: { url: "public" }, name: "docs.changed" }, runId: "research-1", workType: "research" };
  const withDocs = { ...job, docs: { notes: "private notes" } };

  it.each([
    { given: withDocs, name: "caller docs" },
    { given: event, name: "an event" },
    { given: { ...withDocs, docs: { evidence: "a log" }, workType: "investigation" }, name: "a template with docs" },
  ])("drops default tools for $name, says so in one line, and otherwise submits what peonTools off submits", async ({ given }) => {
    const { submissions, tools } = setup();
    const out = await run(tools.peon_run(given));
    expect(out.isError, out.text).toBe(false);
    const sent = only(submissions);
    expect(sent.granted).toEqual([]);
    expect(sent.prompt).not.toMatch(/read-only tools|web_search/u);
    expect(out.text.split("\n").filter((line) => line.startsWith("Research tools: none."))).toHaveLength(1);
    expect(out.text).not.toContain("private notes");
    const off = setup({ peonTools: "off" });
    await run(off.tools.peon_run(given));
    expect(JSON.stringify(submissions)).toBe(JSON.stringify(off.submissions));
  });

  it.each([
    { given: withDocs, name: "caller docs" },
    { given: event, name: "an event" },
    { given: { ...withDocs, docs: { subject: "diff" }, peon: "change-review@1", workType: undefined }, name: "a template" },
  ])("refuses tools named with $name before any host call, and says how to split the work", async ({ given }) => {
    const { fake, submissions, tools } = setup();
    const { workType, ...rest } = given;
    const asked = { ...rest, ...(workType === undefined ? {} : { workType }), tools: ["web_search"] };
    const one = await run(tools.peon_run(asked));
    const swarm = await run(tools.peon_swarm({ jobs: [{ ...job, runId: "fine" }, asked] }));
    for (const out of [one, swarm]) {
      expect(out.isError).toBe(true);
      expect(out.text).toContain("ResearchRefused");
      expect(out.text).toContain("run the research first without docs, then pass its findings as a doc to a second run");
    }
    expect(submissions).toEqual([]);
    expect(fake.calls.inspect).toEqual([]);
  });

  it.each([undefined, ["web_search"]])("submits a brief holding {{docs.artifact}} as a doc, untouched and without tools (tools: %s)", async (named) => {
    const brief = "Explain what {{docs.artifact}} means in a prompt.";
    const { submissions, tools } = setup();
    const out = await run(tools.peon_run({ ...job, brief, ...(named === undefined ? {} : { tools: named }) }));
    expect(out.isError, out.text).toBe(false);
    const sent = only(submissions);
    expect(sent.docs["peon-input"]).toBe(brief);
    expect(docRefs(sent.prompt)).toEqual(["peon-input"]);
    expect(sent.granted).toEqual([]);
    expect(out.text).toContain("Research tools: none. The brief holds {{docs.<name>}} text");
  });

  it("drops default tools for a template even when the caller attached no docs, since the template seeds its own", async () => {
    const [evidence] = askTemplate.spec.inputs;
    const loaded: LoadedTemplate = { ...askTemplate, spec: { ...askTemplate.spec, inputs: [{ ...evidence, required: false }] } };
    const request = Schema.decodeSync(PeonRequest)({ base: null, desk: DESK, input: { docs: {}, kind: "brief", text: BRIEF }, runId: "template-1", schema: "peons.request.v1", scope: [], target: { kind: "template", template: "fix-ask", version: 2 } });
    const bare = compileRun(request, null, loaded);
    expect(bare).not.toBeInstanceOf(Prompt);
    expect(compileRun(request, null, loaded, { peonTools: "on" })).toEqual(bare);
    expect(compileRun(request, null, loaded, { peonTools: "on", tools: ["web_search"] })).toMatchObject({ tag: "ResearchRefused" });
    const routed = { ...request, target: { kind: "work-type" as const, workType: "research" } };
    const route = { concept: "research", route: { source: "test", specialist: { peon: "fix-ask@2" }, status: "provisional" as const, why: "test" }, tableVersion: 1 };
    const defaulted = await Promise.resolve(compileRun(routed, route, loaded, { peonTools: "on" }));
    expect(defaulted instanceof Prompt ? undefined : defaulted.note).toContain("A template seeds its own docs");
    expect(JSON.stringify(defaulted)).not.toContain("web_search");
  });

  it("counts the jobs that lost their tools in one swarm line", async () => {
    const { tools } = setup();
    const out = await run(tools.peon_swarm({ jobs: [{ brief: "a", docs: { notes: "n" } }, { brief: "b" }, { brief: "c", docs: { notes: "n" } }] }));
    expect(out.isError, out.text).toBe(false);
    expect(out.text.split("\n").filter((line) => line.includes("Research tools: none."))).toEqual([expect.stringMatching(/^2 of 3 jobs · /u)]);
  });

  it("leaves a checkout's submission alone, and says its research step gets no tools", async () => {
    const { submissions, tools } = setup();
    const out = await run(tools.peon_run({ ...job, checkout: { repo: "example/docs", sha: "a".repeat(40) } }));
    expect(out.isError, out.text).toBe(false);
    const [sent] = submissions;
    expect(Object.keys(sent?.docs ?? {})).toEqual([FROZEN_DOC, "peon-input"]);
    expect(Object.keys(sent?.plan.machine.states ?? {}).toSorted()).toEqual(["done", "research", "work"]);
    expect(out.text).toContain("Research tools: none. A checkout run");
  });
});

describe("reading a run with no docs back", () => {
  it("gives status, read, verify, swarm status and a retry the same record, from one readRun each", async () => {
    const { fake, submissions, tools } = setup();
    await run(tools.peon_run(job));
    expect(fake.calls.read).toEqual([]);
    finish(fake);
    const { read, status, verify } = readers(tools);
    const shown = await run(status);
    expect(shown.data).toMatchObject({ result: { artifact: { name: "artifact", sha256: sha256("the findings") }, runId: job.runId, type: "peon.done" }, run: { docBytes: { artifact: 12 } } });
    expect(JSON.stringify(shown.data)).not.toContain(FROZEN_DOC);
    const text = await run(read);
    expect(text.isError, text.text).toBe(false);
    expect(text.text).toContain("the findings");
    const checked = await run(verify);
    expect(checked.text).toMatch(/^➖ doc-sha256:artifact/u);
    const again = await run(tools.peon_run(job));
    expect(again.data).toMatchObject({ result: { type: "peon.done" } });
    expect(fake.calls.read).toEqual([ID, ID, ID, ID]);
    expect(submissions).toHaveLength(1);

    const swarm = await run(tools.peon_swarm({ briefs: ["a", "b"], swarmId: "pair" }));
    expect(swarm.data).toMatchObject({ results: [{ status: "running" }, { status: "running" }] });
    finish(fake, mischiefRunId(DESK, "pair-0"));
    const both = await run(tools.peon_status({ swarmId: "pair" }));
    expect(both.data).toMatchObject({ counts: { done: 1, running: 1 } });
  });

  it("answers a blocked run without reading it again after the reply is delivered", async () => {
    const { fake, tools } = setup();
    await run(tools.peon_run(job));
    fake.patch(ID, { awaiting: [{ key: "work", messageId: "ask-1", to: DESK, writes: null }], status: "waiting-for-reply" });
    const out = await run(tools.peon_answer({ answer: "yes", messageId: "ask-1", runId: job.runId }));
    expect(out.data).toMatchObject({ result: { status: "running" } });
    expect(fake.calls.deliver).toHaveLength(1);
    expect(fake.calls.read).toEqual([ID]);
  });

  it("reads a v2 leaf's record, whose frozen run id is the Mischief id itself", async () => {
    const { fake, submissions, tools } = setup();
    await run(tools.peon_run(job));
    const { plan } = only(submissions);
    const leaf = `${ID}-a1`;
    const goal = plan.goal?.replace('"runId":"research-1"', `"runId":"${leaf}"`) ?? "";
    await run(fake.host.submit(leaf, { ...plan, goal }, {}).pipe(Effect.orDie));
    const out = await run(tools.peon_status({ runId: leaf }));
    expect(out.data).toMatchObject({ result: { runId: leaf, status: "running" } });
    expect(frozenInGoal(goal, `${ID}-a2`)).toBeUndefined();
  });

  it.each([
    { edit: (goal: string) => goal.replace(`"desk":"${DESK}"`, '"desk":"other/desk"'), name: "another desk's" },
    { edit: (goal: string) => goal.replace('"runId":"research-1"', '"runId":"research-2"'), name: "another run's" },
    { edit: (goal: string) => goal.slice(0, -1), name: "a malformed" },
    { edit: (goal: string) => goal.split("\n")[0] ?? null, name: "a goal without a" },
    { edit: () => null, name: "a plan with no goal and so no" },
  ])("treats $name record as a missing one", async ({ edit }) => {
    const { fake, tools } = setup();
    await run(tools.peon_run(job));
    finish(fake);
    setGoal(fake, edit);
    const { read, status, verify } = readers(tools);
    const [shown, text, checked] = await Promise.all([run(status), run(read), run(verify)]);
    expect(shown.data).toMatchObject({ result: { tag: "FrozenRouteMissing", type: "peon.refused" } });
    expect(text.data).toEqual({ tag: "UnknownRun" });
    expect(checked.data).toEqual({ tag: "VerifyRefused" });
    expect(checked.text).toContain(`no ${FROZEN_DOC} doc`);
  });

  it.each([
    { change: (host: RunHostPort): RunHostPort => ({ ...host, read: () => Effect.fail(new HostFailure({ message: "HostFailure: readRun is down" })) }), name: "fails" },
    { change: (host: RunHostPort): RunHostPort => ({ ...host, read: (runId) => host.read(`gone-${runId}`) }), name: "doesn't know the run" },
  ])("reports a host failure when readRun $name, and never submits the run again", async ({ change }) => {
    const { fake, submissions, tools } = setup({ change });
    await run(tools.peon_run(job));
    await run(tools.peon_swarm({ briefs: ["a"], swarmId: "one" }));
    const { read, status, verify } = readers(tools);
    const outs = await Promise.all([status, read, verify, tools.peon_run(job), tools.peon_status({ swarmId: "one" })].map(run));
    for (const out of outs) {
      expect(out).toMatchObject({ data: { tag: "HostFailure" }, isError: true });
      expect(out.text).toContain("readRun");
    }
    expect(submissions).toHaveLength(2);
    expect(fake.calls.submit).toHaveLength(2);
  });

  it("never calls readRun for runs that carry the doc", async () => {
    const { fake, tools } = setup({ peonTools: "off" });
    await run(tools.peon_run(job));
    await run(tools.peon_swarm({ briefs: ["a", "b", "c"], swarmId: "old" }));
    finish(fake);
    const { read, status, verify } = readers(tools);
    const outs = await Promise.all([status, read, verify, tools.peon_run(job), tools.peon_status({ swarmId: "old" })].map(run));
    expect(outs.map(({ isError }) => isError)).toEqual([false, false, false, false, false]);
    expect(fake.calls.read).toEqual([]);
  });

  it("files a failed run and a failed submit on the issue board under the caller's run id", async () => {
    const filed: Parameters<Reporter["file"]>[0][] = [];
    const reporter: Reporter = { file: (issue) => {filed.push(issue);}, reset: () => {filed.length = 0;}, settled: async () => {await Promise.resolve();} };
    const { fake, tools } = setup({ reporter });
    await run(tools.peon_run(job));
    fake.patch(ID, { failures: [{ key: "work", reason: "stream closed" }], status: "failed" });
    await run(tools.peon_status({ runId: job.runId }));
    expect(filed).toMatchObject([{ error: "stream closed", subject: "peon:research-1", thing: "peon research" }]);
    const down = setup({ change: (host) => ({ ...host, submit: () => Effect.fail(new HostFailure({ message: "HostFailure: you called Mischief submitPlan" })) }), reporter });
    await run(down.tools.peon_run({ ...job, runId: "research-2" }));
    expect(filed[1]).toMatchObject({ subject: "peon:research-2" });
  });
});

describe("run identity", () => {
  // Hashed from the caller's input before this change: { base, input, scope, target, tools }.
  const { runId: _runId, ...auto } = job;
  const digest = sha256(canonical({ base: null, input: { docs: {}, kind: "brief", text: BRIEF }, scope: [], target: { kind: "work-type", workType: "research" }, tools: [...RESEARCH_TOOLS] }));
  const oldRun = async (runId: string) => {
    // With peonTools off the compiler still submits the old way: the brief and the record as docs.
    const old = setup({ peonTools: "off" });
    await run(old.tools.peon_run({ ...job, runId }));
    finish(old.fake, mischiefRunId(DESK, runId));
    return old.fake;
  };

  it("returns a run submitted the old way when its auto id is retried", async () => {
    const runId = `auto-${digest.slice(0, 24)}`;
    const fake = await oldRun(runId);
    const { submissions, tools } = setup({ fake });
    const out = await run(tools.peon_run(auto));
    expect(out.data).toMatchObject({ mischiefRunId: mischiefRunId(DESK, runId), result: { runId, type: "peon.done" } });
    expect(submissions).toEqual([]);
    expect(fake.calls.read).toEqual([]);
  });

  it("resumes a swarm recorded the old way", async () => {
    const fake = await oldRun("old-swarm-0");
    const { store, submissions, tools } = setup({ fake });
    store.store.set("/work/.peons/swarms/old-swarm.json", JSON.stringify({ jobs: [{ digest, runId: "old-swarm-0" }], schema: "peons.swarm.v2", swarmId: "old-swarm" }));
    const out = await run(tools.peon_swarm({ briefs: [BRIEF], swarmId: "old-swarm" }));
    expect(out.data).toMatchObject({ results: [{ runId: "old-swarm-0", type: "peon.done" }] });
    expect(submissions).toEqual([]);
  });
});

describe("the live host's readRun", () => {
  it("posts the run id and keeps only the plan's goal", async () => {
    const { host, seen } = await liveHost(async () => await jsonResponse({ journal: [{ entry: "private", key: "k" }], plan: { goal: "g", id: "p", version: 1 }, planVersion: 1, runId: ID }));
    expect(await run(host.read(ID).pipe(Effect.orDie))).toEqual({ plan: { goal: "g" } });
    expect(seen).toEqual([{ body: JSON.stringify({ runId: ID }), url: "http://m.example/readRun" }]);
  });

  // Mischief's two refusals for a caller granted inspectRun but not readRun (worker-handler.ts admit and fleetCapabilityRefusal).
  it("gives a caller without a readRun grant the missing-record answer, not a host failure", async () => {
    const report = { docs: {}, planId: ID, planVersion: 1, runId: ID, status: "done", transitions: 1, value: "done" };
    const { host, seen } = await liveHost(async (url) => url.endsWith("/readRun") ? await jsonResponse({ error: "NotGranted", message: "Fleet defaults do not grant this capability." }, 403) : await jsonResponse(report));
    const { tools } = setup({ change: () => host });
    const { read, status, verify } = readers(tools);
    const [shown, text, checked] = await Promise.all([run(status), run(read), run(verify)]);
    expect(shown.data).toMatchObject({ result: { tag: "FrozenRouteMissing", type: "peon.refused" }, run: { status: "done" } });
    expect(text.data).toEqual({ tag: "UnknownRun" });
    expect(checked.data).toEqual({ tag: "VerifyRefused" });
    const again = await run(tools.peon_run(job));
    expect(again.data).toMatchObject({ result: { tag: "FrozenRouteMissing" } });
    expect(seen.map(({ url }) => url)).not.toContain("http://m.example/submitPlan");
  });

  it.each([
    { body: { runId: ID }, status: 200, why: "outside the RunRecord schema" },
    { body: { _tag: "FleetDirectoryUnconfirmed", message: "Try again soon." }, status: 403, why: "Try again soon." },
    { body: { error: "NotGranted", message: "Bad token." }, status: 401, why: "Bad token." },
    { body: { _tag: "UnknownRun", runId: ID }, status: 422, why: "readRun does not know it" },
  ])("surfaces $why as a host failure in peon_status", async ({ body, status, why }) => {
    const report = { docs: {}, planId: ID, planVersion: 1, runId: ID, status: "running", transitions: 0, value: "work" };
    const { host } = await liveHost(async (url) => url.endsWith("/readRun") ? await jsonResponse(body, status) : await jsonResponse(report));
    const { tools } = setup({ change: () => host });
    const out = await run(tools.peon_status({ runId: job.runId }));
    expect(out).toMatchObject({ data: { tag: "HostFailure" }, isError: true });
    expect(out.text).toContain(why);
  });
});
