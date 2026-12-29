// The desk tools, as Effects over the run-host port. Every input decodes with Effect Schema where it
// enters; every refusal is a 4-line prompt; every result is a contract handle or record. The tools
// never send mail, archive, push, deploy or start a timer: a wait is the caller's watch over
// peon_status.
//
// Idempotency is Mischief's. peon_run and workflow_run derive the Mischief run id from (desk, runId),
// inspect it, and submit only when the host has no such run, so a crash anywhere between submit and
// the record costs no second submit. Nothing is cached locally.
import nodePath from "node:path";
import { StringDecoder } from "node:string_decoder";

import { Array as Arr, Effect, Option, Result, Schema } from "effect";

import { Brief, Check, Checkout, PeonRequest, ResearchTool } from "../../src/contract.ts";
import { DocKey, FROZEN_DOC, INPUT_DOC, ModelOverride, Prompt, canonical, compileRun, findThink, isCompound, isFinal, issuesOf, mischiefRunId, nameOf, prompt, researchToolsFor, selectModel, sha256, thinkNames } from "../../src/compile.ts";
import type { Compiled, FrozenStep, MischiefStep, MischiefSubmission, StateNode } from "../../src/compile.ts";
import { withFrictionNote } from "../../src/friction.ts";
import { RouteRefused, resolveRoute } from "../../src/routing.ts";
import type { Resolved } from "../../src/routing.ts";
import { decodeVerdict, docText, escalationId, fromRunReport, frozenOf, verdictDocs } from "../../src/run-report.ts";
import { quotesOf, verdicts, verifyQuotes } from "../../src/verdicts.ts";
import type { Verdict } from "../../src/verdicts.ts";
import type { Addressed, PeonRunResult, RunReport, SubmitRefused } from "../../src/run-report.ts";
import { decodeDefinedWorkflow, defineWorkflow, failurePolicies, gates, stepKinds, workflowRun } from "../../src/workflow.ts";
import { compositionRefused, decodeComposition, defineComposition, reconcile } from "../../src/workflow-v2.ts";
import type { DefinedComposition, Reconciled } from "../../src/workflow-v2.ts";
import { requiresOf } from "../../src/think-template.ts";
import type { LoadedTemplate } from "../../src/think-template.ts";
import type { Catalog } from "./catalog.ts";
import { BodyRefused, isBodyError } from "./submission.ts";
import { recordedHost } from "./host.ts";
import type { RunHostPort } from "./host.ts";
import { observersFor, reportingHost } from "./fleet-issue.ts";
import type { Reporter } from "./fleet-issue.ts";
import { writeOutputFile } from "./output-file.ts";
import { NonBlank, decodeToolParams } from "./tool-params.ts";

export interface ToolOutput {
  readonly text: string;
  readonly data: unknown;
  readonly isError: boolean;
}

export interface Files {
  readonly read: (path: string) => Effect.Effect<Uint8Array | null, Prompt>;
  readonly write: (path: string, text: string) => Effect.Effect<void, Prompt>;
}

export interface ToolDeps {
  readonly host: Effect.Effect<RunHostPort, Prompt>;
  readonly desk: Effect.Effect<string, Prompt>;
  readonly catalog: Catalog;
  readonly files: Files;
  readonly cwd: string;
  readonly checkout?: boolean;
  readonly peonTools?: "on" | "off";
  // Files run failures and peon friction on the fleet issue board as this desk (fleet-issue.ts).
  readonly reporter?: Reporter;
}

const DEBUG = "read extensions/pi/tools.ts in joelhooks/peons";
export const SWARM_MAX = 64;
export const DEEPSEEK_SWARM_MAX = 512;
const SWARM_PREVIEW_LINES = 20;
const SWARM_PREVIEW_LINE_LENGTH = 300;
const SWARM_DIR = ".peons/swarms";

const refusal = (refused: Prompt): ToolOutput => ({ data: { tag: refused.tag }, isError: true, text: refused.message });

const params = <S extends Schema.Top & { readonly DecodingServices: never }>(tool: string, schema: S, shape: string) => (raw: unknown): Effect.Effect<S["Type"], Prompt> => {
  const decoded = decodeToolParams(schema, raw);
  return Result.isFailure(decoded)
    ? Effect.fail(prompt({ accepted: shape, debug: DEBUG, did: `called ${tool}`, fix: `call ${tool}(${shape})`, tag: "ParamsRefused", why: `its arguments do not decode: ${issuesOf(decoded.failure)}` }))
    : Effect.succeed(decoded.success);
};

const resultText = (result: PeonRunResult, readHint = false): string => {
  const profile = "profile" in result && !("profileFallback" in result) ? result.profile : undefined;
  const detail = profile === undefined ? "" : ` · ${profile.model} ${profile.thinking}`;
  const label = `${result.runId}${detail}`;
  if (!("type" in result)) {return `🪓 running · ${label} · ${result.template === null ? "no template" : nameOf(result.template.template, result.template.version)}. Watch it with peon_status({ runId: ${JSON.stringify(result.runId)} }).`;}
  if (result.type === "peon.done") {
    return `✅ done · ${label} · artifact ${result.artifact.kind === "doc" ? result.artifact.name : "artifact"} sha256 ${result.artifact.kind === "commit" ? result.artifact.sha : result.artifact.sha256}. Check it with peon_verify.${readHint ? ` Read it with peon_read({ runId: ${JSON.stringify(result.runId)} }).` : ""}`;
  }
  if (result.type === "peon.blocked") {
    return `⏸ blocked · ${label} · step ${result.step} · message ${result.messageId}\n${result.question}${result.choices.length === 0 ? "" : `\nChoices: ${result.choices.join(", ")}`}`;
  }
  if (result.type === "peon.failed") {
    if (result.tag === "NeedsTool") {return `${result.tag}: ${result.fix}\nRun: ${result.runId} failed at step ${result.step}${detail}`;}
    return `${result.tag}: run ${result.runId} failed at step ${result.step}${detail}\nAccepted: ${result.accepted}\nFix: ${result.fix}\nDebug: ${result.debug}`;
  }
  return `${result.tag}: run ${result.runId} was refused before it started\nAccepted: ${result.accepted}\nFix: ${result.fix}\nDebug: ${result.debug}`;
};

const output = (result: PeonRunResult, extra: Record<string, unknown> = {}, readHint = false): ToolOutput => ({
  data: { result, ...extra },
  isError: "type" in result && result.type === "peon.refused",
  text: resultText(result, readHint),
});

const refusedRecord = (request: Addressed, template: string, route: FrozenStep["route"], refused: Prompt): PeonRunResult => ({
  accepted: refused.accepted,
  debug: `${refused.why}${refused.why.endsWith(".") ? "" : "."} ${refused.debug}`,
  desk: request.desk,
  fix: refused.fix,
  route,
  runId: request.runId,
  schema: "peons.record.v1",
  tag: refused.tag,
  template,
  type: "peon.refused",
});

// Inspect first, submit only when the host has no such run. A host lookup, not a local cache, is what
// makes this safe across a crash.
const submitChecked = (host: RunHostPort, compiled: Compiled, request: Addressed, refusedTemplate: string, route: FrozenStep["route"]) =>
  Effect.gen(function* submitOnceGen() {
    const existing = yield* host.inspect(compiled.runId).pipe(
      Effect.asSome,
      Effect.catchTag("UnknownRun", () => Effect.succeed(Option.none<RunReport>())),
    );
    if (Option.isSome(existing)) {return { existing: existing.value, result: fromRunReport(existing.value, request) };}
    const result = yield* host.submit(compiled.runId, compiled.plan, compiled.docs).pipe(
      Effect.map((report) => fromRunReport(report, request)),
      Effect.catchTag("PlanRefused", (refused) => {
        if (refused instanceof BodyRefused) {return Effect.succeed(refusedRecord(request, refusedTemplate, route, refused.refusal));}
        const submitted: SubmitRefused = { errors: refused.errors, kind: "submit-refused", route, template: refusedTemplate };
        return Effect.succeed(fromRunReport(submitted, request));
      }),
    );
    return { existing: undefined, result };
  });

export const submitOnce = (...args: Parameters<typeof submitChecked>) => submitChecked(...args).pipe(Effect.map(({ result }) => result));

const hostFailure = (tool: string) => (failure: { readonly message: string }) =>
  failure.message.startsWith("DeskUnset:") ? Effect.succeed<ToolOutput>({ data: { tag: "DeskUnset" }, isError: true, text: failure.message }) :
  Effect.succeed<ToolOutput>({ data: { tag: "HostFailure" }, isError: true, text: failure.message.startsWith("HostFailure:") ? failure.message : `HostFailure: you called ${tool}, and it failed because ${failure.message}\nAccepted: a reachable Mischief worker\nFix: retry the same call\nDebug: ${DEBUG}` });

const finish = (tool: string) => (effect: Effect.Effect<ToolOutput, Prompt | { readonly _tag: "HostFailure"; readonly message: string }>) =>
  effect.pipe(
    Effect.catchTags({
      HostFailure: hostFailure(tool),
      Prompt: (refused) => Effect.succeed(refusal(refused)),
    }),
  );

// Mischief's terminal statuses; stuck and envelope-exceeded are resumable halts.
const ended = (report: RunReport) => ["done", "failed", "aborted", "amendment-refused"].includes(report.status);

const failureLine = (failure: { readonly message: string; readonly _tag: string }) => {
  const line = failure.message.split("\n")[0] ?? failure._tag;
  return (line === "" ? failure._tag : line).slice(0, 200);
};

const abortChecked = (host: RunHostPort, id: string, report: RunReport, reason: string) =>
  Effect.gen(function* abortCheckedGen() {
    if (ended(report)) {return { kind: "alreadyEnded" as const, status: report.status };}
    const sent = yield* host.abort(id, undefined, reason).pipe(Effect.result);
    if (Result.isSuccess(sent) && sent.success.status === "aborted") {return { kind: "stopped" as const, status: "aborted" };}
    const checked = yield* host.inspect(id).pipe(Effect.result);
    if (Result.isSuccess(checked)) {
      if (checked.success.status === "aborted") {return { kind: "stopped" as const, status: "aborted" };}
      if (ended(checked.success)) {return { kind: "alreadyEnded" as const, status: checked.success.status };}
    }
    const mayFinish = Result.isFailure(sent) ? sent.failure._tag === "HostFailure" && sent.failure.timedOut === true : !ended(sent.success);
    const why = Result.isFailure(sent)
      ? `${mayFinish ? "Abort not confirmed" : "Stop request failed"}: ${failureLine(sent.failure)}`
      : `Abort not confirmed: worker answered ${sent.success.status}.`;
    const recheck = Result.isFailure(checked) ? ` Recheck failed: ${failureLine(checked.failure)}` : "";
    return { kind: "notConfirmed" as const, mayFinish, reason: `${why}${recheck}`, status: null };
  });
const abortWarning = "The stop was asked for but isn't confirmed. A run in the middle of a model call can still finish. Check later with peon_status.";
const abortReasonSummary = (results: readonly { readonly reason?: string }[]) => {
  const reasons = new Map<string, number>();
  for (const { reason } of results) {
    if (reason !== undefined) {reasons.set(reason, (reasons.get(reason) ?? 0) + 1);}
  }
  return [...reasons].toSorted((a, b) => b[1] - a[1]).slice(0, 3).map(([why, count]) => `${count} × ${why}`);
};

const RUN_SHAPE = '{ workType: "<concept>" | peon: "<template>[@<version>]", brief: "<text>", docs?: { <slug>: "<text>" } | event: { name, data }, base?: { repo, sha }, checkout?: { repo: "<owner/repo>", sha: "<40 hex>" }, scope?: ["<path>"], tools?: ["web_search" | "web_fetch" | "github_search" | "github_read", ...], runId?: "<id>" }';
const RunParams = Schema.Struct({
  base: Schema.optionalKey(Schema.Struct({ repo: Schema.String, sha: Schema.String })),
  brief: Schema.optionalKey(NonBlank),
  checkout: Schema.optionalKey(Schema.Struct({ repo: Schema.String, sha: Schema.String })),
  docs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  event: Schema.optionalKey(Schema.Struct({ data: Schema.Json, name: Schema.String })),
  model: Schema.optionalKey(ModelOverride),
  peon: Schema.optionalKey(NonBlank),
  runId: Schema.optionalKey(NonBlank),
  scope: Schema.optionalKey(Schema.Array(Schema.String)),
  tools: Schema.optionalKey(Schema.Array(ResearchTool)),
  workType: Schema.optionalKey(NonBlank),
});

// Pi 1.5.2 and 1.11.0 core/tools/{read,bash}: inspect only the final line.
// A quoted notice or a notice between joined files is indistinguishable from prose.
const rangeNotice = /^\[Showing lines (?<start>\d{1,9})-(?<end>\d{1,9}) of (?<total>\d{1,9})(?: \(50\.0KB limit\))?\. (?:Use offset=(?<offset>\d{1,9}) to continue\.|(?:Full output|Could not save the full output): .+)\]$/u;
const pageNotice = /^\[(?<remaining>\d{1,9}) more lines in file\. Use offset=(?<offset>\d{1,9}) to continue\.\]$/u;
const longLineNotice = /^\[Line (?<line>\d{1,9}) is \d{1,9}\.\d[KM]B, exceeds 50\.0KB limit\. Use bash: sed -n '\k<line>p' .+ \| head -c 51200\]$/u;
const tailNotice = /^\[Showing last (?:\d{1,9}B|\d{1,9}\.\d[KM]B) of line (?<line>\d{1,9}) \(line is (?:\d{1,9}B|\d{1,9}\.\d[KM]B)\)\. (?:Full output|Could not save the full output): .+\]$/u;

const checkText = (tool: string, field: string, text: string) => {
  const trimmed = text.trimEnd();
  const line = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
  const range = rangeNotice.exec(line)?.groups;
  const page = pageNotice.exec(line)?.groups;
  const long = longLineNotice.exec(line)?.groups;
  const tail = tailNotice.exec(line)?.groups;
  if (!range && !page && !long && !tail) {return Effect.void;}
  const offset = range?.offset ?? page?.offset ?? "1";
  const target = long?.line ?? tail?.line;
  let seen = `only the tail of line ${target}`;
  if (range) {seen = `only lines ${range.start} to ${range.end} of ${range.total}`;}
  if (page) {seen = `only through line ${Number(offset) - 1} of ${Number(offset) - 1 + Number(page.remaining)}`;}
  if (long) {seen = `a size warning instead of line ${long.line}`;}
  const recover = target === undefined ? `page the source with offset=${offset} and limit, or split it into docs` : `fetch line ${target} with bash or split that line into smaller docs`;
  return Effect.fail(prompt({
    accepted: "complete evidence or an intentional excerpt",
    debug: "Pi read and bash append a notice when they cut output",
    did: `called ${tool}`,
    fix: `in codemode, tools.bash({ command: "cat <file>" }) returns up to 1 MB whole (check truncated); tools.read cuts at 50 KB. Otherwise ${recover}; compare the combined byte count with wc -c. For an intentional excerpt, remove the notice line and retry`,
    tag: "CutEvidence",
    why: `${field} ends with a Pi truncation notice; the peon would see ${seen}`,
  }));
};

const checkEvidence = (tool: string, given: Pick<typeof RunParams.Type, "brief" | "docs">, prefix = "") => Effect.gen(function* checkEvidenceGen() {
  if (given.brief !== undefined) {yield* checkText(tool, `${prefix}brief`, given.brief);}
  for (const [slug, text] of Object.entries(given.docs ?? {})) {yield* checkText(tool, `${prefix}docs.${slug}`, text);}
});

const isBriefDocSlug = Schema.is(Brief.fields.docs.key);
const checkDocSlugs = (tool: string, field: string, docs: Readonly<Record<string, string>> | undefined) => {
  const bad = Object.keys(docs ?? {}).find((slug): boolean => !isBriefDocSlug(slug));
  if (bad === undefined) {return Effect.void;}
  const normalized = bad.toLowerCase().replaceAll(/[^a-z0-9-]/gu, "-").replace(/^[^a-z]+/u, "").slice(0, 48);
  const suggested = normalized === "" ? "doc" : normalized;
  return Effect.fail(prompt({
    accepted: "doc slugs matching ^[a-z][a-z0-9-]{0,47}$ (1–48 characters, starting with a lowercase letter)",
    debug: "read src/contract.ts Brief.docs in joelhooks/peons",
    did: `called ${tool}`,
    fix: `rename ${JSON.stringify(bad)} to ${JSON.stringify(suggested)} in ${field} and retry`,
    tag: "ParamsRefused",
    why: `${field} slug ${JSON.stringify(bad)} does not match the doc slug rule`,
  }));
};

const SwarmJob = Schema.Struct({ digest: Schema.String, runId: Schema.String });
const SwarmManifest = Schema.Union([
  Schema.Struct({ runIds: Schema.Array(Schema.String), schema: Schema.Literal("peons.swarm.v1"), swarmId: Schema.String }),
  Schema.Struct({ jobs: Schema.Array(SwarmJob), schema: Schema.Literal("peons.swarm.v2"), swarmId: Schema.String }),
]);
const swarmRunIds = (manifest: typeof SwarmManifest.Type): readonly string[] => ("jobs" in manifest ? manifest.jobs.map(({ runId }) => runId) : manifest.runIds);

const SWARM_SHAPE = `{ briefs: ["<text>", ...] and/or jobs: [${RUN_SHAPE}, ...] (1 to ${SWARM_MAX} in all, or up to ${DEEPSEEK_SWARM_MAX} if every job resolves to DeepSeek), plus shared workType | peon, model, docs, base, checkout, scope, tools; swarmId?: "<id>" }`;
const SharedJob = RunParams.mapFields(({ brief: _brief, event: _event, runId: _runId, ...shared }) => shared);
const SwarmParams = Schema.Struct({
  ...SharedJob.fields,
  briefs: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  jobs: Schema.optionalKey(Schema.Array(RunParams)),
  swarmId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/u))),
});

// The default target when neither a job nor the swarm names one: research is the fleet's read-only
// fan-out lane (Luna, think-only), the case Joel asked to be one call.
export const SWARM_DEFAULT_WORK_TYPE = "research";

// A job's target (peon or workType) replaces the shared one whole, so the two never mix.
const jobTarget = (job: { readonly peon?: string; readonly workType?: string }) =>
  job.peon === undefined && job.workType === undefined ? null : { ...(job.peon === undefined ? {} : { peon: job.peon }), ...(job.workType === undefined ? {} : { workType: job.workType }) };

// One call: shared fields fill each job; a job's own field wins; briefs become jobs after any explicit
// jobs. The expanded list is the swarm's identity, so the short and long forms of one swarm agree.
export const expandSwarm = (given: typeof SwarmParams.Type): (typeof RunParams.Type)[] => {
  const { briefs, jobs, peon, swarmId: _swarmId, workType, ...shared } = given;
  const sharedTarget = jobTarget({ ...(peon === undefined ? {} : { peon }), ...(workType === undefined ? {} : { workType }) }) ?? { workType: SWARM_DEFAULT_WORK_TYPE };
  const all: (typeof RunParams.Type)[] = [...(jobs ?? []), ...(briefs ?? []).map((brief) => ({ brief }))];
  return all.map(({ peon: ownPeon, workType: ownWorkType, ...own }) => ({
    ...shared,
    ...own,
    ...(jobTarget({ ...(ownPeon === undefined ? {} : { peon: ownPeon }), ...(ownWorkType === undefined ? {} : { workType: ownWorkType }) }) ?? sharedTarget),
  }));
};

const routeOf = (resolved: Resolved | null): FrozenStep["route"] => (resolved === null ? null : { concept: resolved.concept, specialist: resolved.route.specialist, status: resolved.route.status, tableVersion: resolved.tableVersion });

const swarmKinds = ["failed", "refused", "blocked", "missing", "done", "running"] as const;
type SwarmKind = (typeof swarmKinds)[number];
const swarmRecordKinds = {
  "peon.blocked": "blocked",
  "peon.done": "done",
  "peon.failed": "failed",
  "peon.refused": "refused",
} as const satisfies Record<Extract<PeonRunResult, { type: string }>["type"], SwarmKind>;
const swarmKind = (result: PeonRunResult | null): SwarmKind => {
  if (result === null) {return "missing";}
  return "type" in result ? swarmRecordKinds[result.type] : "running";
};

const previewLine = (line: string) => line.length > SWARM_PREVIEW_LINE_LENGTH ? `${line.slice(0, SWARM_PREVIEW_LINE_LENGTH - 1)}…` : line;
const swarmSummary = (counts: Partial<Record<SwarmKind, number>>) => Object.entries(counts).map(([name, count]) => `${count} ${name}`).join(" · ");
const swarmPreview = (results: readonly (PeonRunResult | null)[], runIds: readonly string[], readHint: boolean) => {
  const rows = results.map((result, index) => ({ index, kind: swarmKind(result), result }));
  const counts: Partial<Record<SwarmKind, number>> = {};
  for (const { kind } of rows) {counts[kind] = (counts[kind] ?? 0) + 1;}
  const wide = results.length > SWARM_MAX;
  const visible = wide ? swarmKinds.flatMap((kind) => {
    const group = rows.filter((row) => row.kind === kind);
    return kind === "done" || kind === "running" ? group.slice(0, 4) : group;
  }).slice(0, SWARM_PREVIEW_LINES) : rows;
  const lines = visible.map(({ index, result }) => {
    let reason = "";
    if (result !== null && "type" in result && result.type === "peon.refused") {
      if (result.tag === "SandboxTemplatesDeskOnly" || result.tag === "ToolsRefused") {reason = `: ${result.fix}. ${result.debug}`;}
      else if (isBodyError(result.tag)) {reason = `: ${result.debug}`;}
    }
    const line = `${index}. ${result === null ? `missing · ${runIds[index] ?? ""}` : (resultText(result, readHint).split("\n")[0] ?? "")}${reason}`;
    return wide ? previewLine(line) : line;
  });
  if (visible.length < rows.length) {
    lines.push(`… ${rows.length - visible.length} more runs in tool details (runIds and results). Use peon_status({ runId }) for a single submitted run.`);
  }
  return { counts, lines };
};

// One line per distinct note, however many jobs share it.
const swarmNotes = (notes: readonly (string | undefined)[]) => {
  const counts = new Map<string, number>();
  for (const note of notes) {
    if (note !== undefined) {counts.set(note, (counts.get(note) ?? 0) + 1);}
  }
  return [...counts].map(([note, count]) => `${count} of ${notes.length} jobs · ${note}`);
};

// Check the submitted machine, including all paths and branch steps. Only deterministic
// routing and DeepSeek thinks qualify; judges, sketches and external calls cannot prove that.
const isDeepSeekPlan = (plan: MischiefSubmission): boolean => {
  const model = plan.defaults.agent.model ?? plan.envelope.models[0];
  const stepIsDeepSeek = (step: MischiefStep): boolean => {
    if (step.kind === "think") {return (step.agent?.model ?? model) === "deepseek";}
    if (step.kind === "parallel") {
      return Object.values(step.branches).every(({ states }) => Object.values(states).every(nodeIsDeepSeek));
    }
    return step.kind === "switch";
  };
  const nodeIsDeepSeek = (node: StateNode): boolean => {
    if (isFinal(node)) {return true;}
    if (isCompound(node)) {return Object.values(node.states).every(nodeIsDeepSeek);}
    return stepIsDeepSeek(node.meta.step);
  };
  return model === "deepseek" && Object.values(plan.machine.states).every(nodeIsDeepSeek);
};

const swarmSizeRefused = (length: number) => prompt({
  accepted: SWARM_SHAPE,
  debug: DEBUG,
  did: `called peon_swarm with ${length} jobs`,
  fix: `use at most ${DEEPSEEK_SWARM_MAX} jobs if all resolve to DeepSeek, or ${SWARM_MAX} jobs per call otherwise`,
  tag: "SwarmRefused",
  why: length === 0 ? "it named no briefs and no jobs" : `${length} jobs exceed ${length > DEEPSEEK_SWARM_MAX ? "the absolute cap" : "the cap for a swarm that includes other routes"}: only OpenCode Go DeepSeek can queue up to ${DEEPSEEK_SWARM_MAX}; Sol, Opus and Luna share cliproxy capacity with interactive agents, so other swarms cap at ${SWARM_MAX}`,
});

const withModel = <T extends object>(content: T, model: string | undefined) => (model === undefined ? content : { ...content, model });

const INPUT_SHAPE = 'brief: "<text>", docs?: { <slug>: "<text>" } | event: { name, data }';
const InputParams = { brief: RunParams.fields.brief, docs: RunParams.fields.docs, event: RunParams.fields.event };

const inputOf = (tool: string, given: { readonly brief?: string; readonly docs?: Readonly<Record<string, string>>; readonly event?: { readonly name: string; readonly data: Schema.Json } }) =>
  (given.brief === undefined) === (given.event === undefined)
    ? Effect.fail(prompt({ accepted: INPUT_SHAPE, debug: DEBUG, did: `called ${tool}`, fix: `call ${tool} with exactly one of brief or event`, tag: "ParamsRefused", why: `it got ${given.brief === undefined ? "neither" : "both"} a brief and an event` }))
    : Effect.succeed(given.event === undefined ? { docs: given.docs ?? {}, kind: "brief", text: given.brief ?? "" } : { data: given.event.data, kind: "event", name: given.event.name });

const CHECKOUT_SHAPE = '{ repo: "<owner/repo>", sha: "<40 lowercase hex>" }';
// base only labels the code in the prompt; it mounts nothing. Without checkout the peon sees the brief and docs alone, and its
// "nothing supplied" verdict reads like a clean review (ratcast, Dec 10; Zug's Luna baseline, Dec 10).
const bareBaseOf = (tool: string, given: { readonly base?: unknown; readonly checkout?: unknown }) =>
  given.base === undefined || given.checkout !== undefined
    ? Effect.void
    : Effect.fail(prompt({ accepted: "base together with checkout { repo, sha }, or the code passed as docs without base", debug: DEBUG, did: `called ${tool} with base and no checkout`, fix: `pass the code the peon must read as docs (for change-review@3 the diff as subject), or add checkout { repo: "<owner/repo>", sha: "<40 hex>" } with PEONS_CHECKOUT=on, then call ${tool} again without a bare base`, tag: "ParamsRefused", why: "base names a commit but mounts no files, so the peon would see only the brief and docs and review nothing" }));

const checkoutOf = (tool: string, checkout: { readonly repo: string; readonly sha: string }, enabled: boolean) => {
  if (!enabled) {return Effect.fail(prompt({ accepted: "a job without checkout while PEONS_CHECKOUT is off", debug: DEBUG, did: `called ${tool} with checkout ${checkout.repo}@${checkout.sha}`, fix: `drop checkout, or export PEONS_CHECKOUT=on once the Mischief host runs MISCHIEF_WORKSPACE=on, /reload, and call ${tool} again`, tag: "ParamsRefused", why: "checkout runs each peon in a read-only container on the Mischief host, and this desk has PEONS_CHECKOUT off" }));}
  const { repo, sha }: { readonly repo: string; readonly sha: string } = checkout;
  const bad = [
    ...(Schema.is(Checkout.fields.repo)(repo) ? [] : [`checkout.repo ${JSON.stringify(repo)} is not owner/repo`]),
    ...(Schema.is(Checkout.fields.sha)(sha) ? [] : [`checkout.sha ${JSON.stringify(sha)} is not 40 lowercase hex characters`]),
  ];
  return bad.length === 0 ? Effect.void : Effect.fail(prompt({ accepted: CHECKOUT_SHAPE, debug: DEBUG, did: `called ${tool} with checkout`, fix: `pin the full commit sha (git rev-parse <ref>) and call ${tool} again`, tag: "ParamsRefused", why: bad.join("; ") }));
};

const decodeRequest = (tool: string, candidate: unknown) => {
  const decoded = Schema.decodeUnknownResult(PeonRequest, { errors: "all", onExcessProperty: "error" })(candidate);
  return Result.isFailure(decoded)
    ? Effect.fail(prompt({ accepted: RUN_SHAPE, debug: "read src/contract.ts PeonRequest in joelhooks/peons", did: `called ${tool}`, fix: `call ${tool}(${RUN_SHAPE})`, tag: "ParamsRefused", why: `the request does not decode as peons.request.v1: ${issuesOf(decoded.failure)}` }))
    : Effect.succeed(decoded.success);
};

const claimOutcome = (claimed: string | undefined, actual: string) => {
  if (claimed === undefined) {return "skip";}
  return claimed === actual ? "pass" : "fail";
};

const outcomeIcon = { fail: "❌", pass: "✅", skip: "➖" } as const;

const verdict = (name: string, actual: { sha256: string; bytes: number }, claimed: string | undefined): ToolOutput => {
  const check = Schema.decodeSync(Check)({ detail: `sha256 ${actual.sha256} · ${actual.bytes} bytes${claimed === undefined ? " · no claimed sha256 to compare" : ""}`, name, outcome: claimOutcome(claimed, actual.sha256) });
  return { data: { check, evidence: actual }, isError: check.outcome === "fail", text: `${outcomeIcon[check.outcome]} ${name}: ${check.detail}` };
};

const quoteDetail = (decoded: ReturnType<typeof decodeVerdict>, writes: string, verdictName: string, bad: readonly { readonly source: string }[], quotes: readonly unknown[]): string => {
  if (!decoded.ok) {return `the ${writes} doc is not a ${verdictName} verdict: ${decoded.why}`;}
  if (bad.length === 0) {return `${quotes.length} of ${quotes.length} quotes are exact substrings of the docs they cite`;}
  const where = bad.map((quote) => `${quote.source} #${quotes.indexOf(quote) + 1}`);
  return `${bad.length} of ${quotes.length} quotes are not exact substrings of the docs they cite: ${where.join(", ")}`;
};

const quoteCheckOf = (report: RunReport, writes: string, verdictName: keyof typeof verdicts, cites: Readonly<Record<string, string>>, decoded: ReturnType<typeof decodeVerdict>) => {
  const docs = Object.fromEntries(Object.entries(cites).flatMap(([cited, held]) => (report.docs[held] === undefined ? [] : [[cited, docText(report.docs[held])]])));
  const quotes = decoded.ok ? quotesOf(decoded.verdict) : [];
  const bad = decoded.ok ? verifyQuotes(decoded.verdict, docs) : [];
  return Schema.decodeSync(Check)({
    detail: quoteDetail(decoded, writes, verdictName, bad, quotes),
    name: `verdict-quotes:${writes}`,
    outcome: decoded.ok && bad.length === 0 ? "pass" : "fail",
  });
};

const READ_LIMIT = 60 * 1024;
const VIEW_LIMIT = 4 * 1024;
const utf8Prefix = (bytes: Buffer, limit: number): string => new StringDecoder("utf-8").write(bytes.subarray(0, limit));
const outputRunDir = (runId: string): string => {
  const escaped = encodeURIComponent(runId);
  // A legal run ID with many separators can exceed a filesystem's 255-byte component limit.
  return escaped.length <= 255 ? escaped : `%${Buffer.from(runId).toString("base64url")}`;
};

const VerdictJson = Schema.Union(Object.values(verdicts));
const parseVerdict = Schema.decodeUnknownOption(VerdictJson);
const parseVerdictText = Schema.decodeUnknownOption(Schema.fromJsonString(VerdictJson));

const verdictSections = (value: Verdict): { claims: readonly string[]; counts: string } => {
  switch (value.schema) {
    case "peons.verdict.change-review.v1": {
      return {
        claims: [
          `Verdict: ${value.verdict}`,
          ...(value.verdict === "needs-evidence" ? ["Run the named checks and decide. No new review.", ...value.unverified.map((check) => `- ${check}`)] : []),
          ...(value.blockers.some(({ repro }) => repro !== undefined) ? ["Owner: run the steps before treating a failure as a blocker."] : []),
          "Blockers:",
          ...value.blockers.flatMap(({ claim, repro }, index) => {
            const title = /^\s*\d+[.)]\s/u.test(claim) ? claim : `${index + 1}. ${claim}`;
            return repro === undefined ? [title] : [title, `   Given: ${repro.given}`, `   Happens: ${repro.happens}`, `   Expected: ${repro.expected}`];
          }),
          "Findings:",
          ...value.findings.map(({ claim }) => `- ${claim}`),
        ],
        counts: `Checked: ${value.checked.length} · Unverified: ${value.unverified.length}`,
      };
    }
    case "peons.verdict.investigation.v1": {
      return {
        claims: [`Verdict: ${value.answer} (${value.confidence} confidence)`, "Findings:", ...value.findings.map(({ claim }) => `- ${claim}`)],
        counts: `Measured findings: ${value.findings.filter(({ measured }) => measured).length} · Unmeasured items: ${value.unmeasured.length}`,
      };
    }
    case "peons.verdict.dead-code.v1":
    case "peons.verdict.dead-code.v2": {
      return {
        claims: ["Verdict: dead-code review", "Findings:", ...value.items.map(({ id, verdict: decision }) => `- ${id}: ${decision}`)],
        counts: `Items: ${value.items.length} · Unsure: ${value.items.filter((item) => item.verdict === "unsure").length}`,
      };
    }
    default: {
      const unexpected: never = value;
      return unexpected;
    }
  }
};

const verdictView = (value: Verdict): string => {
  const { claims, counts } = verdictSections(value);
  const bytes = Buffer.from(claims.join("\n"));
  const view = bytes.length > VIEW_LIMIT ? `${utf8Prefix(bytes, VIEW_LIMIT)}\n[View clipped]` : bytes.toString("utf-8");
  return `${view}\n${counts}`;
};

const readResult = ({ name, doc, step, report, bytes, text, path }: { name: string; doc: Schema.Json; step: FrozenStep | undefined; report: RunReport; bytes: Buffer; text: string; path: string | null }): ToolOutput => {
  const declared = step !== undefined && step.verdict !== null
    ? { cites: step.cites, decoded: decodeVerdict(step.verdict, doc, verdictDocs(step, report.docs)), name: step.verdict }
    : null;
  const check = declared === null ? null : quoteCheckOf(report, name, declared.name, declared.cites, declared.decoded);
  const view = declared?.decoded.ok === true ? declared.decoded.verdict : Option.getOrNull(typeof doc === "string" ? parseVerdictText(doc) : parseVerdict(doc));
  const digest = sha256(bytes);
  const lines = [
    ...(check === null ? [] : [`${outcomeIcon[check.outcome]} ${check.name}: ${check.detail}`]),
    `${name} · sha256 ${digest} · ${bytes.length} bytes`,
    ...(view === null ? [] : [verdictView(view)]),
    ...(path === null ? [] : [`Full doc: ${path} · showing up to ${READ_LIMIT} UTF-8 bytes`]),
    "",
    path === null ? text : utf8Prefix(bytes, READ_LIMIT),
  ];
  return { data: { bytes: bytes.length, check, doc: name, path, sha256: digest }, isError: check?.outcome === "fail", text: lines.join("\n") };
};

const listing = (entry: { readonly runnable: boolean; readonly digest: string | null; readonly cellReady: boolean }): string => {
  if (entry.runnable) {return `runnable, digest ${entry.digest?.slice(0, 12) ?? "?"}`;}
  if (entry.digest !== null) {return "retired";}
  return entry.cellReady ? "no template yet" : "not cell-ready";
};

const decodeStored = (bytes: Uint8Array) => {
  try {
    const stored = decodeDefinedWorkflow(JSON.parse(Buffer.from(bytes).toString("utf-8")));
    return stored instanceof Prompt ? null : stored;
  } catch {
    return null;
  }
};

type Targeted = { readonly resolved: Resolved | null; readonly loaded: LoadedTemplate | null } | { readonly refused: ToolOutput };

// Which route or template a request names, or the refusal that says why none runs.
const targetOf = (catalog: Catalog, request: Pick<PeonRequest, "desk" | "runId" | "target">, templatesAccepted: string): Targeted => {
  const refusedAs = (template: string, route: FrozenStep["route"], refused: Prompt): Targeted => ({ refused: output(refusedRecord(request, template, route, refused)) });
  if (request.target.kind === "work-type") {
    const route = resolveRoute(catalog.routing, request.target.workType);
    if (route instanceof RouteRefused) {return refusedAs("unrouted", null, prompt({ accepted: route.accepted.join(", "), debug: "read routing.json in joelhooks/peons", did: "called peon_run", fix: 'call peon_run({ workType: "<one accepted concept>", brief })', tag: "RouteRefused", why: `work type ${JSON.stringify(route.workType)} has no route: ${route.reason}` }));}
    const {specialist} = route.route;
    if (!("peon" in specialist)) {return { loaded: null, resolved: route };}
    const loaded = findThink(catalog.think, specialist.peon) ?? null;
    if (loaded === null) {return refusedAs(specialist.peon.split("@")[0] ?? "unrouted", { concept: route.concept, specialist, status: route.route.status, tableVersion: route.tableVersion }, prompt({ accepted: templatesAccepted, debug: "read catalog.json and templates/ in joelhooks/peons", did: "called peon_run", fix: "call peon_catalog, then peon_run with a template it lists as runnable", tag: "TemplateRefused", why: `the route for ${route.concept} names ${specialist.peon}, which is not a cell-ready think template in this catalog` }));}
    return { loaded, resolved: route };
  }
  const wanted = `${request.target.template}${request.target.version === null ? "" : `@${request.target.version}`}`;
  const loaded = findThink(catalog.think, wanted) ?? null;
  if (loaded === null) {return refusedAs(request.target.template, null, prompt({ accepted: templatesAccepted, debug: "read catalog.json and templates/ in joelhooks/peons", did: "called peon_run", fix: 'call peon_run({ peon: "<one accepted template>", brief, docs })', tag: "TemplateRefused", why: `template ${wanted} is not a cell-ready think template in this catalog` }));}
  return { loaded, resolved: null };
};

const decodeTarget = Schema.decodeUnknownOption(PeonRequest.fields.target);
const targetInputOf = (given: typeof RunParams.Type) => {
  const [name, version] = (given.peon ?? "").split("@");
  return given.workType === undefined
    ? { kind: "template", template: name, version: version === undefined ? null : Number(version) }
    : { kind: "work-type", workType: given.workType };
};

const checkSwarmDocSlugs = (asked: typeof SwarmParams.Type) => Effect.gen(function* checkSwarmDocSlugsGen() {
  yield* checkDocSlugs("peon_swarm", "docs", asked.docs);
  for (const [index, job] of (asked.jobs ?? []).entries()) {
    yield* checkDocSlugs("peon_swarm", `jobs[${index}].docs`, job.docs);
  }
});

// For wide swarms the compiled plan settles the size limit before doc-slug errors.
// Compile with only legal doc keys; the original arguments must still pass
// checkSwarmDocSlugs before any manifest or host write, so a projected job never runs.
const wideSwarmProbe = (job: typeof RunParams.Type): typeof RunParams.Type =>
  job.docs === undefined ? job : { ...job, docs: Object.fromEntries(Object.entries(job.docs).filter(([slug]) => isBriefDocSlug(slug))) };

export const makeTools = (deps: ToolDeps) => {
  const { catalog } = deps;
  const grantsOf = (job: typeof RunParams.Type) => ({ peonTools: deps.peonTools ?? "off", ...(job.tools === undefined ? {} : { tools: job.tools }) });
  const grantIdentity = (job: typeof RunParams.Type) => {
    const tools = researchToolsFor(job.workType, grantsOf(job));
    return tools.length === 0 ? {} : { tools };
  };
  const templatesAccepted = thinkNames(catalog.think).join(", ") || "none yet";
  // Size checks do not need valid evidence docs. Unresolved routes get their usual
  // refusal later; resolved wide routes still get a full compiled-plan check.
  const usesOtherRoute = (job: typeof RunParams.Type, desk: string): boolean => {
    if ((job.workType === undefined) === (job.peon === undefined)) {return false;}
    const target = decodeTarget(targetInputOf(job));
    if (Option.isNone(target)) {return false;}
    const choice = targetOf(catalog, { desk, runId: job.runId ?? "swarm-preflight", target: target.value }, templatesAccepted);
    if ("refused" in choice) {return false;}
    const selected = selectModel(choice.resolved, choice.loaded, { ...job, tool: "peon_swarm" });
    if (selected instanceof Prompt) {return false;}
    const specialist = selected?.route.specialist;
    return choice.loaded !== null || (specialist !== undefined && "profile" in specialist && specialist.profile.model !== "deepseek");
  };
  // Every host call a tool makes goes through the reporting wrapper, named for that tool.
  const { reporter } = deps;
  const hostFor = (tool: string) => deps.host.pipe(Effect.map((host) => (reporter === undefined ? recordedHost(host) : reportingHost(recordedHost(host), observersFor(reporter, tool)))));

  const peon_catalog = (raw: unknown) =>
    params("peon_catalog", Schema.Struct({}), "{}")(raw ?? {}).pipe(
      Effect.map((): ToolOutput => {
        const runnable = new Set(thinkNames(catalog.think));
        const entries = catalog.entries.map((entry) => {
          const loaded = findThink(catalog.think, nameOf(entry.template, entry.version));
          const requires = loaded === undefined ? entry.requires : requiresOf(loaded);
          return { cellReady: entry.cellReady, digest: loaded?.digest ?? null, kind: entry.kind, model: entry.model, needs: entry.needs, ...(requires === undefined ? {} : { requires }), runnable: runnable.has(nameOf(entry.template, entry.version)), summary: entry.summary, template: entry.template, thinking: entry.thinking, version: entry.version };
        });
        const routes = Object.entries(catalog.routing.routes).map(([concept, route]) => ({ concept, specialist: route.specialist, status: route.status, why: route.why }));
        const lines = [
          `🪓 ${entries.length} catalog peons (${runnable.size} runnable), ${routes.length} routes (table v${catalog.routing.version}); outcome rates are unmeasured until outcome events land.`,
          ...entries.map((entry) => `- ${nameOf(entry.template, entry.version)} · ${entry.kind} · ${entry.model} ${entry.thinking} · ${listing(entry)}${entry.requires === undefined || entry.requires.length === 0 ? "" : ` · requires ${entry.requires.join(", ")}`}`),
          ...catalog.unlisted.map((tool) => `- ${nameOf(tool.template, tool.version)} · tool peon, not in catalog.json · ${tool.model} ${tool.thinking} · digest ${tool.digest.slice(0, 12)} · not run by peon_run`),
          ...routes.map((route) => `- ${route.concept} → ${"peon" in route.specialist ? route.specialist.peon : `${route.specialist.profile.model} ${route.specialist.profile.thinking}`} (${route.status})`),
          ...catalog.problems.map((problem) => `! ${problem}`),
        ];
        return {
          data: { concepts: Object.keys(catalog.routing.scheme.concepts).toSorted(), entries, outcomeRates: "unmeasured", problems: catalog.problems, routes, tableVersion: catalog.routing.version, unlisted: catalog.unlisted, workflow: { failurePolicies, gates, stepKinds }, workflowV2: { maxMapLeaves: 64, retryCap: 2, stepKinds: ["peon", "workflow", "map", "gather"] } },
          isError: false,
          text: lines.join("\n"),
        };
      }),
      finish("peon_catalog"),
    );

  const swarmPath = (swarmId: string) => nodePath.join(deps.cwd, SWARM_DIR, `${swarmId}.json`);
  const storedSwarm = (swarmId: string) =>
    deps.files.read(swarmPath(swarmId)).pipe(
      Effect.map((bytes) => {
        if (bytes === null) {return null;}
        try {
          const decoded = Schema.decodeUnknownOption(SwarmManifest)(JSON.parse(Buffer.from(bytes).toString("utf-8")));
          return Option.isSome(decoded) ? decoded.value : "unreadable";
        } catch {
          return "unreadable";
        }
      }),
    );
  const recordSwarm = (swarmId: string, jobs: readonly (typeof SwarmJob.Type)[]) =>
    deps.files.write(swarmPath(swarmId), `${JSON.stringify({ jobs, schema: "peons.swarm.v2", swarmId }, null, 2)}\n`);

  const runOf = (tool: string, given: typeof RunParams.Type, desk: string, defaultRunId: (content: unknown) => string) =>
    Effect.gen(function* runOfGen() {
      if ((given.workType === undefined) === (given.peon === undefined))
        {return yield* prompt({ accepted: RUN_SHAPE, debug: DEBUG, did: `called ${tool}`, fix: `call ${tool} with exactly one of workType or peon, like { workType: "research", brief }`, tag: "ParamsRefused", why: `it got ${given.workType === undefined ? "neither" : "both"}` });}
      const input = yield* inputOf(tool, given);
      yield* bareBaseOf(tool, given);
      const target = targetInputOf(given);
      const { checkout } = given;
      const checkoutFields = checkout === undefined ? {} : { checkout };
      const content = { base: given.base ?? null, input, scope: given.scope ?? [], target };
      const identity = withModel({ ...content, ...checkoutFields, ...grantIdentity(given) }, given.model);
      const runId = given.runId ?? defaultRunId(identity);
      const request = yield* decodeRequest(tool, { desk, runId, schema: "peons.request.v1", ...content });
      const refusedAs = (template: string, route: FrozenStep["route"], refused: Prompt) => ({ refused: output(refusedRecord(request, template, route, refused)) });
      const targeted = targetOf(catalog, request, templatesAccepted);
      if ("refused" in targeted) {return { refused: targeted.refused };}
      const { loaded, resolved: routed } = targeted;
      const refusedName = loaded?.spec.template ?? routed?.concept.replaceAll("_", "-") ?? "unrouted";
      const resolved = selectModel(routed, loaded, { ...given, tool });
      if (resolved instanceof Prompt) {return { ...refusedAs(refusedName, routeOf(routed), resolved), retired: resolved.tag === "TemplateRetired" };}
      if (checkout !== undefined) {yield* checkoutOf(tool, checkout, deps.checkout === true);}
      const compiled = compileRun({ ...request, ...checkoutFields }, resolved, loaded, grantsOf(given));
      if (compiled instanceof Prompt) {return refusedAs(refusedName, routeOf(resolved), compiled);}
      const route = compiled.frozen.steps[compiled.frozen.final]?.route ?? null;
      const submit = (host: RunHostPort) => Effect.gen(function* submitPrepared() {
        const send = (run: Compiled) => submitChecked(host, { ...run, plan: withFrictionNote(run.plan) }, request, refusedName, route);
        const { existing, result } = yield* send(compiled);
        const note = "Web and GitHub tools are only for listed desks. This run works without them.";
        const { researchGrant } = compiled;
        // Identical default and explicit grants hash alike. Research inlines the brief, whereas
        // the fallback stores peon-input. Don't report that existing run as an explicit grant.
        if (researchGrant !== undefined && existing !== undefined && Object.hasOwn(existing.docs, INPUT_DOC)) {
          if (researchGrant === "default") {return { note, result };}
          const conflict = prompt({ accepted: "an existing run with the requested tools", debug: "inspectRun returned a doc-based run", did: `called ${tool}`, fix: "ask your desk to run it, pass evidence as docs, or use tools: []", tag: "ToolsRefused", why: "this ID already runs without web and GitHub tools" });
          return { note: undefined, result: refusedRecord(request, refusedName, route, conflict) };
        }
        // Only a rejected default grant can fall back. A checkout still requires a listed desk.
        if (researchGrant !== "default" ||
          !("type" in result && result.type === "peon.refused" && result.tag === "SandboxTemplatesDeskOnly")) {
          return { note: compiled.note, result };
        }
        // Recompile the ordinary doc-based plan, keeping the original identity and inspect-before-submit.
        const bare = compileRun(request, resolved, loaded);
        if (bare instanceof Prompt) {return { note: undefined, result: refusedRecord(request, refusedName, route, bare) };}
        const fallback = yield* send(bare);
        return { note: "type" in fallback.result && fallback.result.type === "peon.refused" ? undefined : note, result: fallback.result };
      });
      return { compiled, digest: sha256(canonical(identity)), request, submit };
    });

  const peon_run = (raw: unknown) =>
    Effect.gen(function* peonRunGen() {
      const given = yield* params("peon_run", RunParams, RUN_SHAPE)(raw);
      yield* checkDocSlugs("peon_run", "docs", given.docs);
      yield* checkEvidence("peon_run", given);
      const desk = yield* deps.desk;
      const prepared = yield* runOf("peon_run", given, desk, (content) => `auto-${sha256(canonical(content)).slice(0, 24)}`);
      if ("refused" in prepared) {
        if ("retired" in prepared && prepared.retired && given.runId !== undefined) {
          const host = yield* hostFor("peon_run");
          const id = mischiefRunId(desk, given.runId);
          const existing = yield* host.inspect(id).pipe(Effect.catchTag("UnknownRun", () => Effect.succeed(null)));
          if (existing !== null) {return output(fromRunReport(existing, { desk, runId: given.runId }), { mischiefRunId: id });}
        }
        return prepared.refused;
      }
      const host = yield* hostFor("peon_run");
      const { result, note } = yield* prepared.submit(host);
      const { runId } = prepared.compiled;
      const out = output(result, { mischiefRunId: runId, ...(note === undefined ? {} : { note }) });
      return note === undefined || out.isError ? out : { ...out, text: `${out.text}\n${note}` };
    }).pipe(finish("peon_run"));

  const prepareSwarmInput = (raw: unknown) => Effect.gen(function* prepareSwarmInputGen() {
    const asked = yield* params("peon_swarm", SwarmParams, SWARM_SHAPE)(raw);
    const count = (asked.jobs?.length ?? 0) + (asked.briefs?.length ?? 0);
    if (count < 1 || count > DEEPSEEK_SWARM_MAX) {return yield* swarmSizeRefused(count);}
    yield* checkEvidence("peon_swarm", asked);
    for (const [index, job] of (asked.jobs ?? []).entries()) {yield* checkEvidence("peon_swarm", job, `jobs[${index}].`);}
    for (const [index, brief] of (asked.briefs ?? []).entries()) {yield* checkText("peon_swarm", `briefs[${index}]`, brief);}
    const jobs = expandSwarm(asked);
    const wide = count > SWARM_MAX;
    const desk = yield* deps.desk;
    if (wide && jobs.some((job) => usesOtherRoute(job, desk))) {return yield* swarmSizeRefused(count);}
    const checkSlugs = checkSwarmDocSlugs(asked);
    if (!wide) {yield* checkSlugs;}
    const identity = jobs.map((job) => {
      const { tools: _tools, ...content } = job;
      return { ...content, ...grantIdentity(job) };
    });
    const swarmId = asked.swarmId ?? `swarm-${sha256(canonical(identity)).slice(0, 16)}`;
    return { checkSlugs, desk, jobs, swarmId, wide };
  });

  const peon_swarm = (raw: unknown) =>
    Effect.gen(function* peonSwarmGen() {
      const { checkSlugs, desk, jobs: expanded, swarmId, wide } = yield* prepareSwarmInput(raw);
      const planned = expanded.map((job, index) => job.runId ?? `${swarmId}-${index}`);
      const repeated = planned.filter((runId, index) => planned.indexOf(runId) !== index);
      if (repeated.length > 0)
        {return yield* prompt({ accepted: "a distinct runId per job, or no runId so each defaults to <swarmId>-<index>", debug: DEBUG, did: `called peon_swarm with ${planned.length} jobs`, fix: "give each job its own runId, or drop runId from the jobs", tag: "SwarmRefused", why: `runId ${[...new Set(repeated)].join(", ")} names more than one job, so they would collapse into one run` });}
      const stored = yield* storedSwarm(swarmId);
      const sameJobs = (jobs: readonly (typeof SwarmJob.Type)[]) => stored !== null && stored !== "unreadable" && "jobs" in stored && canonical(stored.jobs) === canonical(jobs);
      const refuseReuse = () =>
        prompt({ accepted: "the same jobs as the first call with this swarmId, or a new swarmId", debug: `read ${nodePath.join(SWARM_DIR, `${swarmId}.json`)}`, did: `called peon_swarm with swarmId ${swarmId}`, fix: "call peon_swarm without swarmId, or with a new one", tag: "SwarmRefused", why: "an earlier swarm with this id holds different jobs (by run id or content digest), and reusing it would report its old results as answers to the new jobs" });
      const prepared = [];
      for (const [index, job] of expanded.entries()) {
        const one = yield* runOf("peon_swarm", wide ? wideSwarmProbe(job) : job, desk, () => `${swarmId}-${index}`).pipe(Effect.result);
        prepared.push(one);
      }
      const refusals = prepared.flatMap((one, index) => {
        if (Result.isFailure(one)) {return [{ index, text: one.failure.message }];}
        return "refused" in one.success ? [{ index, text: one.success.refused.text }] : [];
      });
      const ready = prepared.flatMap((one) => (Result.isSuccess(one) && !("refused" in one.success) ? [one.success] : []));
      if (wide) {
        if (ready.some(({ compiled }) => !isDeepSeekPlan(compiled.plan))) {return yield* swarmSizeRefused(expanded.length);}
        yield* checkSlugs;
      }
      if (refusals.length > 0) {
        const visible = wide ? refusals.slice(0, SWARM_PREVIEW_LINES) : refusals;
        const lines = visible.map(({ index, text }) => {
          const line = `job ${index}: ${text.split("\n").join(" · ")}`;
          return wide ? previewLine(line) : line;
        });
        if (visible.length < refusals.length) {lines.push(`… ${refusals.length - visible.length} more refusals in tool details (refusals).`);}
        return { data: { refused: refusals.map(({ index }) => index), ...(wide ? { refusals } : {}), swarmId }, isError: true, text: [`SwarmRefused: you called peon_swarm with ${expanded.length} jobs, and ${refusals.length} would not start, so none started`, ...lines, "Fix: correct the refused jobs and call peon_swarm again; nothing was submitted.", `Debug: peon_catalog lists runnable peons and work-type routes; ${DEBUG}`].join("\n") };
      }
      const jobs = ready.map((one) => ({ digest: one.digest, runId: one.request.runId }));
      if (stored !== null && !sameJobs(jobs)) {return yield* refuseReuse();}
      if (stored === null) {yield* recordSwarm(swarmId, jobs);}
      const host = yield* hostFor("peon_swarm");
      // Drain the four in-flight jobs before reporting a host failure. A lost response
      // is not a confirmed submit; inspect-before-submit reconciles it on retry.
      let submitted = 0;
      const counted: RunHostPort = { ...host, submit: (...args) => host.submit(...args).pipe(Effect.tap(() => Effect.sync(() => {submitted += 1;}))) };
      const results: PeonRunResult[] = [];
      const jobNotes: (string | undefined)[] = [];
      for (const batch of Arr.chunksOf(ready, 4)) {
        const outcomes = yield* Effect.forEach(batch, (one) => one.submit(counted).pipe(Effect.result), { concurrency: 4 });
        for (const outcome of outcomes) {
          if (Result.isFailure(outcome)) {
            const index = results.length;
            const failed = yield* hostFailure("peon_swarm")(outcome.failure);
            if (failed.text.startsWith("DeskUnset:")) {return failed;}
            const context = `swarm ${swarmId} stopped on job ${index} (${planned[index]}); confirmed ${submitted} of ${ready.length} submitted this call`;
            const text = failed.text.replace("HostFailure: ", `HostFailure: ${context}. `).replace("\nDebug:", ". The same call resumes without starting anything twice.\nDebug:");
            return { data: { index, runId: planned[index], submitted, swarmId, tag: "HostFailure" }, isError: true, text };
          }
          results.push(outcome.success.result);
          jobNotes.push(outcome.success.note);
        }
      }
      const runIds = jobs.map(({ runId }) => runId);
      const { counts, lines } = swarmPreview(results, runIds, false);
      const summary = wide ? `${results.length} peons · ${swarmSummary(counts)}` : `${results.length} peons`;
      const notes = swarmNotes(jobNotes);
      return { data: { ...(wide ? { counts } : {}), ...(notes.length === 0 ? {} : { notes }), results, runIds, swarmId }, isError: false, text: [`🪓 swarm ${swarmId} · ${summary}`, ...lines, ...notes, `Watch it with peon_status({ swarmId: "${swarmId}" }); stop queued runs with peon_abort({ swarmId: "${swarmId}" }).`].join("\n") };
    }).pipe(finish("peon_swarm"));

  const inspected = (tool: string, runId: string) =>
    Effect.gen(function* inspectedGen() {
      const desk = yield* deps.desk;
      const host = yield* hostFor(tool);
      const direct = /^peon-[a-f0-9]{40}-a[1-9][0-9]*$/u.test(runId);
      const id = direct ? runId : mischiefRunId(desk, runId);
      const report = yield* host.inspect(id).pipe(
        Effect.catchTag("UnknownRun", () =>
          Effect.fail(prompt({ accepted: "a runId this desk passed to peon_run or workflow_run", debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `called ${tool} for run ${JSON.stringify(runId)}`, fix: `call ${tool} with that runId, or start the run with peon_run`, tag: "UnknownRun", why: `${desk} has no such run on this Mischief host` })),
        ),
      );
      if (direct && frozenOf(report)?.desk !== desk) {return yield* prompt({ accepted: "a v2 leaf belonging to this desk", debug: DEBUG, did: `called ${tool} for a v2 leaf`, fix: "use a leaf id returned by workflow_run from this desk", tag: "UnknownRun", why: "the leaf's frozen record does not name this desk" });}
      return { desk, host, id, report };
    });

  const swarmStatus = (swarmId: string) =>
    Effect.gen(function* swarmStatusGen() {
      const stored = yield* storedSwarm(swarmId);
      if (stored === null || stored === "unreadable")
        {return yield* prompt({ accepted: "a swarmId peon_swarm returned from this working directory", debug: `read ${nodePath.join(SWARM_DIR, `${swarmId}.json`)}`, did: `called peon_status for swarm ${swarmId}`, fix: "call peon_status with the swarmId peon_swarm printed, from the same desk directory", tag: "UnknownSwarm", why: stored === null ? "no swarm with that id was recorded here" : "its record does not decode" });}
      const desk = yield* deps.desk;
      const host = yield* hostFor("peon_status");
      const runIds = swarmRunIds(stored);
      const results = yield* Effect.forEach(runIds, (runId) =>
        host.inspect(mischiefRunId(desk, runId)).pipe(
          Effect.map((report) => fromRunReport(report, { desk, runId })),
          Effect.catchTag("UnknownRun", () => Effect.succeed(null)),
        ), { concurrency: 4 });
      const { counts, lines } = swarmPreview(results, runIds, true);
      return { data: { counts, results, runIds, swarmId }, isError: false, text: [`🪓 swarm ${swarmId} · ${swarmSummary(counts)}`, ...lines].join("\n") };
    });

  const peon_status = (raw: unknown) =>
    Effect.gen(function* peonStatusGen() {
      const asked = yield* params("peon_status", Schema.Union([Schema.Struct({ runId: NonBlank }), Schema.Struct({ swarmId: NonBlank })]), '{ runId: "<id>" } or { swarmId: "<id>" }')(raw);
      if ("swarmId" in asked) {return yield* swarmStatus(asked.swarmId);}
      const given = asked;
      const { desk, report } = yield* inspected("peon_status", given.runId);
      const result = fromRunReport(report, { desk, runId: given.runId });
      const docs = Object.fromEntries(Object.entries(report.docs).filter(([name]) => name !== FROZEN_DOC).map(([name, doc]) => [name, Buffer.byteLength(docText(doc), "utf-8")]));
      const status = { awaiting: (report.awaiting ?? []).map(({ messageId, to }) => ({ messageId, to })), docBytes: docs, failures: (report.failures ?? []).map(({ key }) => key), planVersion: report.planVersion, state: report.value, status: report.status, thinking: report.thinking?.line ?? null, transitions: report.transitions };
      const out = output(result, { run: status }, true);
      return { ...out, text: `${out.text}\nMischief: ${report.status} at ${report.value ?? "no state"} · ${report.transitions} transitions${report.thinking === undefined ? "" : ` · ${report.thinking.line}`}` };
    }).pipe(finish("peon_status"));

  const peon_abort = (raw: unknown) =>
    Effect.gen(function* peonAbortGen() {
      const shape = '{ runId: "<id>", reason?: "<text>" } or { swarmId: "<id>", reason?: "<text>", running?: true }';
      const given = yield* params("peon_abort", Schema.Struct({ reason: Schema.optionalKey(Schema.String), runId: Schema.optionalKey(NonBlank), running: Schema.optionalKey(Schema.Boolean), swarmId: Schema.optionalKey(NonBlank) }), shape)(raw);
      if ((given.runId === undefined) === (given.swarmId === undefined) || (given.runId !== undefined && given.running !== undefined)) {
        return yield* prompt({ accepted: shape, debug: DEBUG, did: "called peon_abort", fix: "supply exactly one of runId or swarmId; running is only for a swarm", tag: "ParamsRefused", why: "the ids or running option do not match one abort shape" });
      }
      const reason = (given.reason === undefined || given.reason.trim() === "" ? "Stopped at the caller's request." : given.reason).slice(0, 200);
      if (given.runId !== undefined) {
        const { host, id, report } = yield* inspected("peon_abort", given.runId);
        const result = yield* abortChecked(host, id, report, reason);
        if (result.kind === "notConfirmed") {
          return yield* prompt({ accepted: "a report confirming aborted or another final status", debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `called peon_abort for run ${JSON.stringify(given.runId)}`, fix: `check later with peon_status({ runId: ${JSON.stringify(given.runId)} })`, tag: "AbortUnconfirmed", why: `${result.mayFinish ? `${abortWarning} ` : ""}${result.reason}` });
        }
        return { data: { ...result, runId: given.runId }, isError: false, text: `${given.runId} · ${result.kind === "stopped" ? "stopped · aborted" : `already ended · ${result.status}`}. Documents remain readable.` };
      }
      const swarmId = given.swarmId ?? "";
      const stored = yield* storedSwarm(swarmId);
      if (stored === null || stored === "unreadable") {
        return yield* prompt({ accepted: "a swarmId peon_swarm returned from this working directory", debug: `read ${swarmPath(swarmId)}`, did: `called peon_abort for swarm ${swarmId}`, fix: "use the recorded swarmId from the same working directory", tag: "UnknownSwarm", why: stored === null ? "no swarm with that id was recorded here" : "its record does not decode" });
      }
      // Resolve the host outside per-run recovery: a planned pause refuses the tool itself.
      yield* hostFor("peon_abort");
      const runIds = swarmRunIds(stored);
      const results = yield* Effect.forEach(runIds, (runId) => Effect.gen(function* abortSwarmRunGen() {
        const first = yield* inspected("peon_abort", runId).pipe(Effect.result);
        if (Result.isFailure(first)) {
          return { kind: first.failure instanceof Prompt && first.failure.tag === "UnknownRun" ? "neverSubmitted" as const : "couldNotCheck" as const, reason: `Could not check: ${failureLine(first.failure)}`, runId, status: null };
        }
        const { host, id, report } = first.success;
        if (given.running !== true && !ended(report) && report.status !== "waiting-for-provider") {return { kind: "leftRunning" as const, runId, status: report.status };}
        return { ...yield* abortChecked(host, id, report, reason), runId };
      }), { concurrency: 4 });
      const counts = { alreadyEnded: 0, couldNotCheck: 0, leftRunning: 0, neverSubmitted: 0, notConfirmed: 0, stopped: 0 };
      for (const result of results) {counts[result.kind] += 1;}
      const uncertain = results.filter((result) => result.kind === "notConfirmed" || result.kind === "couldNotCheck");
      const lines = uncertain.slice(0, 20).map(({ kind, runId }) => `${runId} · ${kind === "notConfirmed" ? "not confirmed" : "could not check"}`);
      if (uncertain.length > 20) {lines.push(`… ${uncertain.length - 20} more`);}
      lines.push(...abortReasonSummary(uncertain));
      if (uncertain.some((result) => result.kind === "notConfirmed" && result.mayFinish)) {lines.push(abortWarning);}
      if (counts.leftRunning > 0) {lines.push(`To stop started runs too, call peon_abort({ swarmId: ${JSON.stringify(swarmId)}, running: true }).`);}
      return { data: { counts, results, runIds, swarmId }, isError: uncertain.length > 0, text: [`swarm ${swarmId} · ${counts.stopped} stopped · ${counts.alreadyEnded} already ended · ${counts.leftRunning} left running · ${counts.neverSubmitted} never submitted · ${counts.notConfirmed} not confirmed · ${counts.couldNotCheck} could not check`, ...lines].join("\n") };
    }).pipe(finish("peon_abort"));

  const peon_answer = (raw: unknown) =>
    Effect.gen(function* peonAnswerGen() {
      const given = yield* params("peon_answer", Schema.Struct({ answer: NonBlank, messageId: NonBlank, runId: NonBlank }), '{ runId: "<id>", messageId: "<awaited message id>", answer: "<text>" }')(raw);
      const { desk, host, id, report } = yield* inspected("peon_answer", given.runId);
      const question = report.status === "waiting-for-joel" ? report.question : undefined;
      if (question !== undefined && given.messageId === escalationId(question)) {
        if (!question.options.includes(given.answer))
          {return yield* prompt({ accepted: question.options.join(", "), debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `answered escalation ${JSON.stringify(given.messageId)} on run ${JSON.stringify(given.runId)}`, fix: `call peon_answer({ runId: ${JSON.stringify(given.runId)}, messageId: ${JSON.stringify(given.messageId)}, answer: "<one of the choices>" })`, tag: "AnswerRefused", why: "the answer is not one of the escalation's choices" });}
        const answered = yield* host.answer(id, given.answer).pipe(
          Effect.catchTags({
            AnswerRefused: (refused) => Effect.fail(prompt({ accepted: question.options.join(", "), debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `answered escalation ${JSON.stringify(given.messageId)}`, fix: `call peon_status({ runId: ${JSON.stringify(given.runId)} })`, tag: "AnswerRefused", why: `Mischief refused the answer: ${refused.reason}` })),
            UnknownRun: () => Effect.fail(prompt({ accepted: "a runId this desk started", debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `answered escalation ${JSON.stringify(given.messageId)}`, fix: `call peon_status({ runId: ${JSON.stringify(given.runId)} })`, tag: "UnknownRun", why: "the run is gone from this Mischief host" })),
          }),
        );
        return output(fromRunReport(answered, { desk, runId: given.runId }));
      }
      const awaiting = report.status === "waiting-for-reply" ? (report.awaiting ?? []).map(({ messageId }) => messageId) : [];
      const open = [...awaiting, ...(question === undefined ? [] : [escalationId(question)])];
      if (!awaiting.includes(given.messageId))
        {return yield* prompt({
          accepted: open.length === 0 ? "none: answer only a run that peon_status reports blocked" : open.join(", "),
          debug: `inspectRun({ runId: ${JSON.stringify(id)} })`,
          did: `answered message ${JSON.stringify(given.messageId)} on run ${JSON.stringify(given.runId)}`,
          fix: `call peon_status({ runId: ${JSON.stringify(given.runId)} }) and answer the messageId its blocked record names`,
          tag: "AnswerRefused",
          why: `the run is ${report.status} and ${open.length === 0 ? "awaits no answer" : "awaits other messages"}`,
        });}
      const asked = (report.awaiting ?? []).find(({ messageId }) => messageId === given.messageId);
      if (asked !== undefined && asked.to !== desk)
        {return yield* prompt({
          accepted: `an ask addressed to ${desk}`,
          debug: `inspectRun({ runId: ${JSON.stringify(id)} })`,
          did: `answered message ${JSON.stringify(given.messageId)} on run ${JSON.stringify(given.runId)}`,
          fix: `ask ${asked.to} to reply to that message by Rat King mail; Mischief's Postbox delivers its signed reply`,
          tag: "AnswerRefused",
          why: `the ask went to ${asked.to}, so only ${asked.to} can answer it; Mischief refuses a reply sent on another name's behalf`,
        });}
      const delivered = yield* host.deliver({ body: given.answer, from: desk, replyTo: given.messageId, runId: id }).pipe(
        Effect.catchTag("ReplyRefused", (refused) =>
          Effect.fail(prompt({ accepted: awaiting.join(", "), debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `answered message ${JSON.stringify(given.messageId)}`, fix: `call peon_status({ runId: ${JSON.stringify(given.runId)} })`, tag: "AnswerRefused", why: `Mischief refused the reply: ${refused.reason}` })),
        ),
      );
      return output(fromRunReport(delivered, { desk, runId: given.runId }));
    }).pipe(finish("peon_answer"));

  const peon_read = (raw: unknown) =>
    Effect.gen(function* peonReadGen() {
      const given = yield* params("peon_read", Schema.Struct({ doc: Schema.optionalKey(NonBlank), runId: NonBlank }), '{ runId: "<id>", doc?: "<doc name>" }')(raw);
      const { desk, id, report } = yield* inspected("peon_read", given.runId);
      const debug = `inspectRun({ runId: ${JSON.stringify(id)} })`;
      const did = `called peon_read for run ${JSON.stringify(given.runId)}`;
      const frozen = frozenOf(report);
      if (frozen?.desk !== desk || frozen.runId !== given.runId) {
        return yield* prompt({ accepted: "a run belonging to this desk", debug, did, fix: "use a runId returned to this desk by peon_run or workflow_run", tag: "UnknownRun", why: "the run's frozen record does not match this desk and runId" });
      }
      if (report.status === "failed" && report.failures?.some((entry) => entry.refusal !== undefined) === true) {
        const result = fromRunReport(report, { desk, runId: given.runId });
        if ("type" in result && result.type === "peon.failed") {return { ...output(result), isError: true };}
      }
      if (report.status !== "done" || report.value === "rejected") {
        return yield* prompt({ accepted: "a finished, non-rejected run", debug, did, fix: `call peon_status({ runId: ${JSON.stringify(given.runId)} })`, tag: "ReadRefused", why: report.value === "rejected" ? "the run was rejected" : `the run is ${report.status}` });
      }
      const name = given.doc ?? frozen.writes;
      const doc = Object.hasOwn(report.docs, name) ? report.docs[name] : undefined;
      if (doc === undefined) {
        const names = Object.keys(report.docs).toSorted().map((key) => JSON.stringify(key));
        return yield* prompt({ accepted: names.join(", ") || "none: the run has no docs", debug, did, fix: "call peon_read with one of the listed doc names", tag: "DocMissing", why: `the run has no doc named ${JSON.stringify(name)}` });
      }
      // In v1 workflows a step's output doc is named after the step. A standalone run uses writes.
      const stepKey = name === frozen.writes ? frozen.final : name;
      const step = Object.hasOwn(frozen.steps, stepKey) ? frozen.steps[stepKey] : undefined;
      const text = docText(doc);
      const bytes = Buffer.from(text);
      let path: string | null = null;
      if (bytes.length > READ_LIMIT) {
        if (!Schema.is(DocKey)(name)) {
          return yield* prompt({ accepted: "a run doc with a valid doc key for a local filename", debug, did, fix: "use a listed output doc key", tag: "ReadRefused", why: "the large doc's name is not safe to write as a filename" });
        }
        path = nodePath.join(deps.cwd, ".peons", "out", outputRunDir(frozen.runId), name);
        const target = path;
        yield* Effect.tryPromise({
          catch: () => prompt({ accepted: "a new writable output path under this working directory", debug: target, did, fix: "if an export already exists, read it or move it aside before retrying; otherwise check the directory and permissions", tag: "FileUnwritable", why: "the export path already exists or the filesystem refused it" }),
          try: async () => {await writeOutputFile({ cwd: deps.cwd, path: target, text });},
        });
      }
      return readResult({ bytes, doc, name, path, report, step, text });
    }).pipe(finish("peon_read"));

  const VERIFY_SHAPE = '{ runId: "<id>", sha256?: "<claimed>" } | { path: "<file>", sha256: "<claimed>" }';
  const peon_verify = (raw: unknown) =>
    Effect.gen(function* peonVerifyGen() {
      const given = yield* params("peon_verify", Schema.Struct({ commit: Schema.optionalKey(NonBlank), path: Schema.optionalKey(NonBlank), runId: Schema.optionalKey(NonBlank), sha256: Schema.optionalKey(NonBlank) }), VERIFY_SHAPE)(raw);
      if (given.commit !== undefined)
        {return yield* prompt({ accepted: VERIFY_SHAPE, debug: DEBUG, did: "asked peon_verify to check a commit", fix: "call packet_verify for the commit, or peon_verify for a doc or file artifact", tag: "VerifyRefused", why: "commit artifacts need a checkout, base and dirty paths, which packet_verify owns" });}
      if (given.path !== undefined) {
        if (given.sha256 === undefined) {return yield* prompt({ accepted: VERIFY_SHAPE, debug: DEBUG, did: "asked peon_verify to check a file", fix: `call peon_verify({ path: ${JSON.stringify(given.path)}, sha256: "<the record's sha256>" })`, tag: "VerifyRefused", why: "it got no claimed sha256" });}
        const path = nodePath.isAbsolute(given.path) ? given.path : nodePath.join(deps.cwd, given.path);
        const bytes = yield* deps.files.read(path);
        if (bytes === null) {return yield* prompt({ accepted: "a readable file path", debug: DEBUG, did: `asked peon_verify to check ${given.path}`, fix: "call peon_verify with the artifact's path", tag: "VerifyRefused", why: "the file does not exist" });}
        return verdict("file-sha256", { bytes: bytes.byteLength, sha256: sha256(bytes) }, given.sha256);
      }
      if (given.runId === undefined) {return yield* prompt({ accepted: VERIFY_SHAPE, debug: DEBUG, did: "called peon_verify", fix: `call peon_verify(${VERIFY_SHAPE})`, tag: "VerifyRefused", why: "it got neither a runId nor a path" });}
      const { report, id } = yield* inspected("peon_verify", given.runId);
      const frozen = frozenOf(report);
      const doc = frozen === null ? undefined : report.docs[frozen.writes];
      if (frozen === null || doc === undefined)
        {return yield* prompt({ accepted: "a run whose record is peon.done", debug: `inspectRun({ runId: ${JSON.stringify(id)} })`, did: `asked peon_verify to check run ${JSON.stringify(given.runId)}`, fix: `call peon_status({ runId: ${JSON.stringify(given.runId)} }) until it is done`, tag: "VerifyRefused", why: frozen === null ? `the run has no ${FROZEN_DOC} doc` : `the run has not written ${frozen.writes} yet (it is ${report.status})` });}
      const text = docText(doc);
      const sha = verdict(`doc-sha256:${frozen.writes}`, { bytes: Buffer.byteLength(text, "utf-8"), sha256: sha256(text) }, given.sha256);
      const step = frozen.steps[frozen.final];
      if (step === undefined || step.verdict === null) {return sha;}
      // A think verdict: every quote must be an exact substring of the doc it cites. The check names
      // sources and positions, never the quotes, so no customer text leaves the run.
      const quoteCheck = quoteCheckOf(report, frozen.writes, step.verdict, step.cites, decodeVerdict(step.verdict, doc));
      const shaCheck = typeof sha.data === "object" && sha.data !== null && "check" in sha.data ? sha.data.check : null;
      const failed = sha.isError || quoteCheck.outcome === "fail";
      return { data: { checks: [shaCheck, quoteCheck].filter((check) => check !== null) }, isError: failed, text: `${sha.text}\n${outcomeIcon[quoteCheck.outcome]} ${quoteCheck.name}: ${quoteCheck.detail}` };
    }).pipe(finish("peon_verify"));

  const workflowPath = (id: string, version: number) => nodePath.join(deps.cwd, ".peons", "workflows", id, `v${version}.json`);

  const compositionDefine = (raw: unknown) =>
    Effect.gen(function* compositionDefineGen() {
      const defined = defineComposition(raw, catalog);
      if (defined instanceof Prompt) {return yield* defined;}
      const path = workflowPath(defined.definition.id, defined.definition.version);
      const existing = yield* deps.files.read(path);
      if (existing !== null) {
        const stored = yield* Effect.try({ catch: () => compositionRefused("the existing version is not JSON"), try: (): unknown => JSON.parse(Buffer.from(existing).toString("utf-8")) });
        const decoded = decodeComposition(stored);
        if (decoded instanceof Prompt || decoded.digest !== defined.digest) {return yield* compositionRefused("this workflow version already holds different content; increment version");}
      }
      const digestPath = nodePath.join(deps.cwd, ".peons", "workflows", "by-digest", `${defined.digest}.json`);
      const addressed = yield* deps.files.read(digestPath);
      const text = `${canonical(defined)}\n`;
      if (addressed === null) {yield* deps.files.write(digestPath, text);}
      else if (Buffer.from(addressed).toString("utf-8") !== text) {return yield* compositionRefused("the content-addressed definition has changed");}
      if (existing === null) {yield* deps.files.write(path, text);}
      return { data: { digest: defined.digest, path: digestPath, versionPath: path }, isError: false, text: `📜 composed workflow ${defined.definition.id} v${defined.definition.version} · ${digestPath}\nCall workflow_run({ workflow: ${JSON.stringify(digestPath)}, brief, docs }); re-call on settle to reconcile.` };
    });

  const workflow_define = (raw: unknown) =>
    Effect.gen(function* workflowDefineGen() {
      const given = yield* params("workflow_define", Schema.Struct({ workflow: Schema.Unknown }), "{ workflow: <peons.workflow.v1 definition> }")(raw);
      if (Schema.is(Schema.Struct({ schema: Schema.Literal("peons.workflow.v2") }))(given.workflow)) {return yield* compositionDefine(given.workflow);}
      const defined = defineWorkflow(given.workflow, catalog);
      if (defined instanceof Prompt) {return yield* defined;}
      const path = workflowPath(defined.definition.id, defined.definition.version);
      const existing = yield* deps.files.read(path);
      if (existing === null) {yield* deps.files.write(path, `${JSON.stringify(defined, null, 2)}\n`);} else {
        const stored = decodeStored(existing);
        if (stored === null || stored.digest !== defined.digest)
          {return yield* prompt({ accepted: `version ${defined.definition.version + 1} or later`, debug: `diff the definition against ${path}`, did: `defined workflow ${defined.definition.id} v${defined.definition.version}`, fix: `call workflow_define({ workflow }) with version: ${defined.definition.version + 1}`, tag: "WorkflowVersionTaken", why: `${path} already holds a different v${defined.definition.version}; versions never change once written` });}
      }
      const steps = Object.entries(defined.steps).map(([step, frozen]) => `- ${step}: ${frozen.template === null ? "no template" : nameOf(frozen.template.template, frozen.template.version)} · ${frozen.profile.model} ${frozen.profile.thinking}${frozen.route === null ? "" : ` (route ${frozen.route.concept}, ${frozen.route.status}, table v${frozen.route.tableVersion})`}`);
      return {
        data: { digest: defined.digest, path, planId: defined.plan.id, states: Object.keys(defined.plan.machine.states), steps: defined.steps },
        isError: false,
        text: [`📜 workflow ${defined.definition.id} v${defined.definition.version} ${existing === null ? "written" : "unchanged"} · ${path} · digest ${defined.digest.slice(0, 12)}`, ...steps, `Run it with workflow_run({ workflow: ${JSON.stringify(path)}, runId: "<id>", brief })`].join("\n"),
      };
    }).pipe(finish("workflow_define"));

  const compositionRun = (defined: DefinedComposition, input: PeonRequest["input"], desk: string) =>
    Effect.gen(function* compositionRunGen() {
      if (desk !== defined.definition.desk) {return yield* compositionRefused(`workflow belongs to ${defined.definition.desk}, not ${desk}`);}
      const inputs: Readonly<Record<string, Schema.Json>> = input.kind === "brief" ? { ...input.docs, brief: input.text } : { event: { data: input.data, name: input.name } };
      const runs: Record<string, RunReport> = {};
      const observed = { input: inputs, runs };
      let state = reconcile(defined, observed);
      if (state instanceof Prompt) {return yield* state;}
      const host = yield* hostFor("workflow_run");
      const inspectedIds = new Set<string>();
      // Discover downstream leaves and retry attempts only from fresh observed reports. No timers.
      for (;;) {
        const ids = state.inspect.filter((id) => !inspectedIds.has(id));
        if (ids.length === 0) {break;}
        const reports = yield* Effect.forEach(ids, (id) => host.inspect(id).pipe(Effect.catchTag("UnknownRun", () => Effect.succeed(null))), { concurrency: 4 });
        for (const [index, id] of ids.entries()) {
          inspectedIds.add(id);
          const report = reports[index];
          if (report !== null && report !== undefined) {runs[id] = report;}
        }
        const next = reconcile(defined, observed);
        if (next instanceof Prompt) {return yield* next;}
        state = next;
      }
      // Every ready leaf has been validated before this write or the first submit. The manifest is
      // content-addressed per reconciliation; it is a receipt, not a mutable scheduler database.
      const manifest = { abort: state.abort, attempts: state.submit.map(({ path, runId, attempt }) => ({ attempt, path, runId })), definition: defined.digest, input: inputs, schema: "peons.workflow-manifest.v2" };
      const manifestId = sha256(canonical(manifest));
      const manifestPath = nodePath.join(deps.cwd, ".peons", "workflow-runs", `${manifestId}.json`);
      const previous = yield* deps.files.read(manifestPath);
      const text = `${canonical(manifest)}\n`;
      if (previous === null) {yield* deps.files.write(manifestPath, text);}
      else if (Buffer.from(previous).toString("utf-8") !== text) {return yield* compositionRefused("the manifest digest no longer matches its contents");}
      // A resumable halt is not a failed attempt until the host makes it terminal. Persist the
      // abort intent first, and never submit that leaf's replacement in this reconciliation.
      const abortResults = yield* Effect.forEach(state.abort, (intent) => host.abort(intent.runId, intent.supersededBy, intent.reason).pipe(
        Effect.map((report) => ({ runId: intent.runId, status: report.status })),
        Effect.catchTag("UnknownRun", () => Effect.fail(compositionRefused(`cannot abort unknown halted run ${intent.runId}; retry after inspecting the host`))),
      ), { concurrency: 4 });
      const results = yield* Effect.forEach(state.submit, (attempt) => host.submit(attempt.runId, attempt.compiled.plan, attempt.compiled.docs).pipe(
        Effect.map((report) => ({ runId: attempt.runId, status: report.status })),
        Effect.catchTag("PlanRefused", (refused) => Effect.fail(compositionRefused(`host refused ${attempt.runId}: ${refused.errors.join("; ")}`))),
      ), { concurrency: 4 });
      const snapshot: Reconciled = state;
      return { data: { abortResults, digest: defined.digest, docs: snapshot.docs, leaves: snapshot.leaves.map(({ latest, path, status }) => ({ attempt: latest.attempt, path, runId: latest.runId, status })), manifest: manifestPath, results, status: snapshot.status, steps: snapshot.steps }, isError: snapshot.status === "failed", text: `🧩 workflow ${defined.definition.id} · ${snapshot.status} · processed ${abortResults.length} abort intents · submitted ${results.length} attempts\nManifest: ${manifestPath}\nRe-call workflow_run with the same definition and input after leaves settle.` };
    });

  const WORKFLOW_RUN_SHAPE = `{ workflow: "<path workflow_define wrote>", runId?: "<v1 id>", ${INPUT_SHAPE} }`;
  const workflow_run = (raw: unknown) =>
    Effect.gen(function* workflowRunGen() {
      const given = yield* params("workflow_run", Schema.Struct({ runId: Schema.optionalKey(NonBlank), workflow: NonBlank, ...InputParams }), WORKFLOW_RUN_SHAPE)(raw);
      const desk = yield* deps.desk;
      yield* checkEvidence("workflow_run", given);
      const input = yield* inputOf("workflow_run", given);
      const path = nodePath.isAbsolute(given.workflow) ? given.workflow : nodePath.join(deps.cwd, given.workflow);
      const bytes = yield* deps.files.read(path);
      if (bytes === null) {return yield* prompt({ accepted: "a path workflow_define returned", debug: DEBUG, did: `called workflow_run for ${given.workflow}`, fix: "call workflow_define({ workflow }) and pass the path it returns", tag: "WorkflowRunRefused", why: "no workflow doc is at that path" });}
      const parsed = yield* Effect.try({ catch: () => prompt({ accepted: "a path workflow_define returned", debug: DEBUG, did: `called workflow_run for ${given.workflow}`, fix: "call workflow_define({ workflow }) again", tag: "WorkflowRunRefused", why: "the workflow doc is not JSON" }), try: (): unknown => JSON.parse(Buffer.from(bytes).toString("utf-8")) });
      if (Schema.is(Schema.Struct({ schema: Schema.Literal("peons.workflow-plan.v2") }))(parsed)) {
        if (given.runId !== undefined) {return yield* compositionRefused("v2 derives attempt ids from content; omit runId");}
        const composition = decodeComposition(parsed);
        if (composition instanceof Prompt) {return yield* composition;}
        const checkedInput = yield* params("workflow_run", PeonRequest.fields.input, INPUT_SHAPE)(input);
        return yield* compositionRun(composition, checkedInput, desk);
      }
      const request = yield* decodeRequest("workflow_run", { base: null, desk, input, runId: given.runId, schema: "peons.request.v1", scope: [], target: { kind: "template", template: "workflow", version: null } });
      const defined = decodeDefinedWorkflow(parsed);
      if (defined instanceof Prompt) {return yield* defined;}
      const compiled = workflowRun(defined, { desk, input: request.input, runId: request.runId });
      if (compiled instanceof Prompt) {return yield* compiled;}
      const host = yield* hostFor("workflow_run");
      const result = yield* submitOnce(host, compiled, request, defined.definition.id, null);
      return output(result, { mischiefRunId: compiled.runId, workflow: { digest: defined.digest, id: defined.definition.id, version: defined.definition.version } });
    }).pipe(finish("workflow_run"));

  return { peon_abort, peon_answer, peon_catalog, peon_read, peon_run, peon_status, peon_swarm, peon_verify, workflow_define, workflow_run };
};
