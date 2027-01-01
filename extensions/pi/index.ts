// peons for Pi: run a peon in one call, or build a workflow from peon steps, on a Mischief host.
// The TypeBox parameters only describe the tools to the model; tools.ts decodes every argument with
// Effect Schema. Snapshot the catalog at startup. The live host still leases
// the desk identity on the first call that needs it.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Cause, Effect, Exit, Schema } from "effect";
import { Type } from "typebox";

import { PeonRequest, RESEARCH_TOOLS } from "../../src/contract.ts";
import { Prompt, prompt } from "../../src/compile.ts";
import { enabled, executeBox } from "./box.ts";
import { loadCatalog } from "./catalog.ts";
import type { Catalog } from "./catalog.ts";
import { deskRequired, leasedSigner, liveWatchHost, makeLiveConnection } from "./live-host.ts";
import type { FleetConfig, LiveOptions } from "./live-host.ts";
import { makeReporter } from "./fleet-issue.ts";
import { DEEPSEEK_SWARM_MAX, SWARM_MAX, makeTools } from "./tools.ts";
import type { Files, ToolOutput } from "./tools.ts";
import { deskOf, liveHost as liveHostWatch } from "../../host-watch/cli.ts";
import { makeHostWatchTool } from "./host-watch-tool.ts";
import { makeWatchTools } from "./watch-tools.ts";
import { makeUntilReader } from "./watch-until.ts";
import type { UntilContext } from "./watch-until.ts";

const Input = {
  brief: Type.Optional(Type.String({ description: "The request in plain words. Never include secrets." })),
  docs: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Named docs for the brief, by slug. A final Pi truncation notice in a doc or brief is refused; page the file or remove the notice for a deliberate excerpt. A think template takes exactly its declared inputs; peon_catalog lists them" })),
  event: Type.Optional(Type.Object({ data: Type.Unknown(), name: Type.String() }, { description: "An event instead of a brief" })),
};

const RouteModel = Type.Optional(Type.Union([Type.Literal("sol"), Type.Literal("luna"), Type.Literal("opus"), Type.Literal("claude-opus-5-5"), Type.Literal("claude-opus-5-6"), Type.Literal("deepseek")], {
  description: 'Override a workType profile. opus means Opus 5.6 for thinks and checkouts. The exact 5.5 and 5.6 names work for both. Checkouts accept Opus or sol (drovr: Opus only). Template pins never change. Use "deepseek" only for read-only gathering, with evidence in docs.',
}));

const ResearchTools = Type.Optional(Type.Array(Type.String({ enum: [...RESEARCH_TOOLS] }), {
  description: "Explicit read-only tool grants when researchTools is on in the peons config, replacing route defaults. [] grants none. Refused with docs, an event or a template; run the research first, then pass its findings as a doc to a second run.",
}));

const RunJob = Type.Object({
  peon: Type.Optional(Type.String({ description: "A runnable catalog template, like change-review@3" })),
  workType: Type.Optional(Type.String({ description: "A work-type concept, like research or bugfix" })),
  ...Input,
  base: Type.Optional(Type.Object({ repo: Type.String(), sha: Type.String() })),
  model: RouteModel,
  runId: Type.Optional(Type.String({ description: "Idempotency key. Default: a digest of the request" })),
  scope: Type.Optional(Type.Array(Type.String())),
  tools: ResearchTools,
});

const TOOL_ACCESS = "When researchTools is on in the peons config, research, gather, scan and skim can search and fetch the web and search and read GitHub (read-only), and tools: [...] grants the same to another workType. Only a plain brief gets them: with docs, an event, a template or a checkout, the host withholds them, and the result says so. So research first without docs, then pass the findings as a doc to a second run. Checkout jobs use shell tools in the workspace. Missing required tools return NeedsTool.";

const PEON_TOOLS = ["peon_catalog", "peon_run", "peon_swarm", "peon_status", "peon_abort", "peon_read", "peon_answer", "peon_verify", "workflow_define", "workflow_run"];

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DEBUG = "read extensions/pi/index.ts in joelhooks/peons";

const files: Files = {
  read: (path) =>
    Effect.tryPromise({
      catch: () => prompt({ accepted: "a readable path", debug: DEBUG, did: `read ${path}`, fix: "check the path and its permissions", tag: "FileUnreadable", why: "the file system refused it" }),
      try: async (): Promise<Uint8Array | null> => {
        try {
          return await readFile(path);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") {return null;}
          throw error;
        }
      },
    }),
  write: (path, text) =>
    Effect.tryPromise({
      catch: () => prompt({ accepted: "a new path under the working directory", debug: DEBUG, did: `wrote ${path}`, fix: "call workflow_define again; an existing version is compared, not overwritten", tag: "FileUnwritable", why: "the file system refused it, or the file appeared meanwhile" }),
      try: async () => {
        await mkdir(nodePath.dirname(path), { recursive: true });
        await writeFile(path, text, { flag: "wx" });
      },
    }),
};

// Missing config is fine; live research stays off unless explicitly enabled. Every Pi on the machine reads
// this file, and a Pi still on older code reads peonTools: it would promise tools and then submit docs, so
// Mischief would withhold them. That is why the switch has a new key and peonTools is ignored here.
const FleetConfigFile = Schema.fromJsonString(Schema.Struct({
  mischiefHost: Schema.optionalKey(Schema.String),
  paused: Schema.optionalKey(Schema.String),
  researchTools: Schema.optionalKey(Schema.Literals(["on", "off"])),
}));
const CONFIG_PATH = process.env.PEONS_CONFIG ?? nodePath.join(homedir(), ".config", "peons", "config.json");
const fleetConfig: Effect.Effect<FleetConfig, Prompt> = files.read(CONFIG_PATH).pipe(
  Effect.flatMap((bytes) =>
    bytes === null
      ? Effect.succeed({})
      : Schema.decodeUnknownEffect(FleetConfigFile)(new TextDecoder().decode(bytes)).pipe(
          Effect.mapError(() => prompt({ accepted: 'optional mischiefHost (worker origin), paused (text), and researchTools ("on" or "off")', debug: DEBUG, did: `read ${CONFIG_PATH}`, fix: `fix ${CONFIG_PATH}, then retry`, tag: "ConfigUnreadable", why: "the peons config is not that JSON shape" })),
        ),
  ),
);

const deskName = (env: NodeJS.ProcessEnv): Effect.Effect<string, Prompt> => {
  const name = deskOf(env);
  if (name === undefined) {return Effect.fail(deskRequired());}
  return Schema.is(PeonRequest.fields.desk)(name)
    ? Effect.succeed(name)
    : Effect.fail(prompt({ accepted: "PEONS_DESK=<this desk's Rat King name, like agent-graph/desk>", debug: DEBUG, did: "called a peons tool that addresses a desk", fix: "export PEONS_DESK in the desk's environment, /reload, then call the tool again", tag: "DeskUnset", why: "PEONS_DESK is not a Rat King desk name" }));
};

const WATCH_TOOLS = ["watch_arm", "watch_list", "watch_status", "watch_cancel", "watch_complete"] as const;
const HOST_WATCH = "host_watch";

/** The session's own Rat King name, which host_watch signs mail as by default. */
const sessionName = (env: NodeJS.ProcessEnv): Effect.Effect<string, Prompt> => {
  // Same precedence as deskName: PEONS_DESK, then RATKING_NAME.
  const name = deskOf(env);
  return name !== undefined && /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/u.test(name)
    ? Effect.succeed(name)
    : Effect.fail(prompt({ accepted: "RATKING_NAME=<this desk's Rat King name>", debug: DEBUG, did: "called host_watch", fix: "run the desk with RATKING_NAME (or PEONS_DESK) set, /reload, then call host_watch again", tag: "DeskUnset", why: "this session has no Rat King name to sign watch mail as" }));
};
const Condition = Type.Union([
  Type.Object({
    expect: Type.Object({ equals: Type.Optional(Type.Unknown()), jsonPath: Type.Optional(Type.String()), regex: Type.Optional(Type.String()), status: Type.Optional(Type.Integer()) }),
    type: Type.Literal("http"), url: Type.String({ description: "Allowlisted HTTPS URL. Never include credentials or secrets." }),
  }),
  Type.Object({
    expect: Type.Object({ pendingClear: Type.Optional(Type.Literal(true)), state: Type.Optional(Type.String({ description: "Box peon lifecycle state, not a run state." })) }),
    peonId: Type.String({ description: "Box peon ID from spawnPeon (at most 40 characters), not a run ID." }), type: Type.Literal("peon"),
  }),
], { description: "HTTP check or box peon lifecycle (spawnPeon), not run completion." });
const Mutate = Type.Object({ requestId: Type.String(), watchId: Type.String() });

const registerWatchTools = (pi: ExtensionAPI, liveOptions: (tool: string) => Effect.Effect<LiveOptions, Prompt>, desk: () => Effect.Effect<string, Prompt>) => {
  const reader = makeUntilReader();
  pi.on("session_start", reader.clear);
  pi.on("tool_result", reader.observe);
  // ctx.executeTool returns Pi's AgentToolCallOutcome; the tool's details are under result.
  const untilPort = (ctx: ExtensionToolContext) => reader.port({
    appendEntry: (type, data) => {pi.appendEntry(type, data);},
    executeTool: async (tool, args) => {
      const outcome: Awaited<ReturnType<UntilContext["executeTool"]>> = await ctx.executeTool(tool, args);
      return outcome;
    },
    sessionManager: ctx.sessionManager,
  });
  const hostWatch = async (_id: string, params: unknown, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) => {
    const run = makeHostWatchTool({ cwd: ctx.cwd, host: liveHostWatch(), self: sessionName(process.env), until: untilPort(ctx) });
    const exit = await Effect.runPromiseExit(run(params), signal === undefined ? undefined : { signal });
    return Exit.isSuccess(exit)
      ? { content: [{ text: exit.value.text, type: "text" as const }], details: exit.value.data, isError: exit.value.isError }
      : { content: [{ text: "HostWatchInterrupted: host_watch stopped without a confirmed result. Call host_watch list before retrying.", type: "text" as const }], details: { tag: "HostWatchInterrupted" }, isError: true };
  };
  const execute = (name: typeof WATCH_TOOLS[number]) => async (_id: string, params: unknown, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) => {
    const until = untilPort(ctx);
    const tools = makeWatchTools({ desk: desk(), host: liveOptions(name).pipe(Effect.map(liveWatchHost)), until });
    const exit = await Effect.runPromiseExit(tools[name](params), signal === undefined ? undefined : { signal });
    return Exit.isSuccess(exit)
      ? { content: [{ text: exit.value.text, type: "text" as const }], details: exit.value.data, isError: exit.value.isError }
      : { content: [{ text: `WatchCallInterrupted: ${name} stopped without a confirmed result. Check watch_list before retrying. For a mutation, reuse the same requestId.`, type: "text" as const }], details: { tag: "WatchCallInterrupted" }, isError: true };
  };
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: "Arm a Mischief durable HTTP or peon watch with a stable requestId and secret-free Rat King message. Or pass fromUntil to move an active, unfired session watch; the local watch is cancelled only after Mischief acknowledges the arm. Mischief checks HTTP status/JSON/body and box peon lifecycles (spawnPeon), not run completion. For shell commands, ssh checks, files, cursor scripts or a plain cadence, use host_watch (systemd user timers on this host).",
    execute: execute("watch_arm"),
    label: "Arm durable watch",
    name: "watch_arm",
    // Pi bridges need one top-level object. Effect decodes exactly one of the two shapes.
    parameters: Type.Object({
      condition: Type.Optional(Condition),
      fromUntil: Type.Optional(Type.String({ description: "Session watch ID; supply no direct arm fields, except timeoutSeconds if needed." })),
      intervalSeconds: Type.Optional(Type.Integer({ minimum: 60 })),
      kind: Type.Optional(Type.Union([Type.Literal("once"), Type.Literal("repeat")])),
      label: Type.Optional(Type.String()),
      message: Type.Optional(Type.Object({ body: Type.String({ maxLength: 20_000 }), summary: Type.String({ maxLength: 280 }) })),
      notify: Type.Optional(Type.Object({ cc: Type.Array(Type.String()), to: Type.Array(Type.String(), { maxItems: 4 }) })),
      requestId: Type.Optional(Type.String()),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    reachesTools: () => ["until"],
  });
  pi.registerTool({
    annotations: { openWorldHint: true, readOnlyHint: true },
    description: "List durable watches, optionally filtered by owner DID or Rat King recipient name.",
    execute: execute("watch_list"), label: "List durable watches", name: "watch_list",
    parameters: Type.Object({ owner: Type.Optional(Type.String()), target: Type.Optional(Type.String()) }),
  });
  pi.registerTool({
    annotations: { openWorldHint: true, readOnlyHint: true },
    description: "Read a durable watch's state, last check, cursor, recent evidence and firing receipts.",
    execute: execute("watch_status"), label: "Durable watch status", name: "watch_status",
    parameters: Type.Object({ watchId: Type.String() }),
  });
  pi.registerTool({
    annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: "Stop a durable watch without marking it complete. Owner or Switchboard only.",
    execute: execute("watch_cancel"), label: "Cancel durable watch", name: "watch_cancel", parameters: Mutate,
  });
  pi.registerTool({
    annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: "Mark a durable watch complete and stop further checks. Owner or Switchboard only.",
    execute: execute("watch_complete"), label: "Complete durable watch", name: "watch_complete", parameters: Mutate,
  });
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: "Durable host watches: a shell condition (optionally over ssh), a cursor script, or a plain cadence, run by a systemd user timer on this host and mailed over Rat King as the owner. Survives Pi restarts, logout and reboot. Use host_watch for shell, ssh, files and plain cadences; use watch_arm for HTTP and box peon lifecycle conditions (not runs) run by Mischief. arm: { summary, message, intervalSeconds (a value that repeats evenly in an hour or a day) | onCalendar, condition?, host?, fire: success|failure|always, kind: once|repeat, to?, cc?, quiet?, timeoutSeconds? }; with no condition it mails every interval. fire=failure suits liveness checks. Repeats mail only when the outcome changes unless dedupeOn=output, fire=always or dedupe=false. Evidence (exit code, last 12 lines) is credential-scanned; never put secrets in the message. arm { fromUntil } moves a live pi-until watch here and then cancels the session copy. owner defaults to this session's Rat King name. Only the owner, peons/desk or switchboard may arm, cancel or read status for an owner, and only peons/desk or switchboard may set cc; list shows other desks' watches as id, owner, label and next run only. These checks keep defaults safe; they are not a security boundary, since every desk runs as the same Unix user.",
    execute: hostWatch,
    label: "Host watch",
    name: HOST_WATCH,
    parameters: Type.Object({
      action: Type.Union([Type.Literal("arm"), Type.Literal("list"), Type.Literal("status"), Type.Literal("cancel")]),
      cc: Type.Optional(Type.Array(Type.String(), { description: "Quiet copies; never woken. Only peons/desk and switchboard may set cc.", maxItems: 8 })),
      checkTimeoutSeconds: Type.Optional(Type.Integer({ description: "Per-check timeout. Default 60.", maximum: 3600, minimum: 1 })),
      condition: Type.Optional(Type.String({ description: "Shell command; exit status decides. Omit for a plain cadence. On new watches $HOSTWATCH_STATE_DIR belongs to the condition alone. On older watches the runner owns state.json, definition.json, log.jsonl, unit.env and lock there." })),
      cwd: Type.Optional(Type.String()),
      dedupe: Type.Optional(Type.Boolean({ description: "Default true: a repeat mails only when the outcome changes, so a second item in a list stays silent. false: mail on every matching check." })),
      dedupeOn: Type.Optional(Type.Literal("output", { description: "\"output\": while matching, mail again when the output (stdout and stderr) changes. Print only sorted item keys, no clock or counter." })),
      fire: Type.Optional(Type.Union([Type.Literal("success"), Type.Literal("failure"), Type.Literal("always")], { description: "success (exit 0, default), failure (nonzero or timeout), always (heartbeat)." })),
      first: Type.Optional(Type.Union([Type.Literal("now"), Type.Literal("afterInterval")])),
      fromUntil: Type.Optional(Type.String({ description: "pi-until watch id to move here; then supply only timeoutSeconds or owner." })),
      heavy: Type.Optional(Type.Boolean({ description: "Fence the condition with the host's worker scope ($HOSTWATCH_SCOPE)." })),
      host: Type.Optional(Type.String({ description: "Run the condition over ssh -o BatchMode=yes on this host; $HOSTWATCH_STATE_DIR isn't set there. Mail still sends locally." })),
      id: Type.Optional(Type.String({ description: "For status/cancel; optional stable id for arm (idempotent)." })),
      intervalSeconds: Type.Optional(Type.Integer({ description: "One of 60, 120, 180, 240, 300, 360, 600, 720, 900, 1200, 1800, 3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400 (repeats evenly in an hour or a day); use onCalendar otherwise.", minimum: 60 })),
      kind: Type.Optional(Type.Union([Type.Literal("once"), Type.Literal("repeat")], { description: "once disables after the first mail. Default repeat." })),
      label: Type.Optional(Type.String()),
      message: Type.Optional(Type.String({ maxLength: 20_000 })),
      onCalendar: Type.Optional(Type.String({ description: "systemd OnCalendar spec, instead of intervalSeconds, for clock gates." })),
      owner: Type.Optional(Type.String({ description: "Rat King name the mail signs as. Default: this session. Only peons/desk and switchboard may set another." })),
      quiet: Type.Optional(Type.Boolean({ description: "Mail waits until the recipient's next turn without waking them; drop quiet if the desk has to act, especially for failure alarms or self-mail." })),
      summary: Type.Optional(Type.String({ maxLength: 280 })),
      timeoutSeconds: Type.Optional(Type.Integer({ description: "Expiry; the owner gets one 'watch expired' mail, which wakes them only if the check still matches.", minimum: 1 })),
      to: Type.Optional(Type.Array(Type.String(), { description: "Default: [owner].", maxItems: 4 })),
    }),
    reachesTools: () => ["until"],
  });
  return [...WATCH_TOOLS, HOST_WATCH];
};

export default function peons(pi: ExtensionAPI) {
  // Share the in-flight read. Exit captures failures even if no tool ever awaits startup.
  let catalog: Promise<Exit.Exit<Catalog, string>> | undefined;
  const readCatalog = async () => {
    const exit = await Effect.runPromiseExit(Effect.suspend(() => loadCatalog(ROOT)));
    if (Exit.isFailure(exit)) {catalog = undefined;}
    return exit;
  };
  catalog = readCatalog();
  // Files what breaks in peon runs as this desk. Optional: without the CLI, nothing changes.
  const reporter = makeReporter({ env: process.env });
  const connect = makeLiveConnection({ fetch, signerFor: leasedSigner, success: reporter.success });
  pi.on("session_start", reporter.reset);
  const connection = (tool: string, configForCall?: FleetConfig) => Effect.gen(function* connectionGen() {
    const config = configForCall ?? (yield* fleetConfig);
    const selected = connect({ config, env: process.env, tool });
    if (selected instanceof Prompt) {return yield* Effect.fail(selected);}
    return selected;
  });
  const liveOptions = (tool: string) => connection(tool).pipe(Effect.map(({ options }) => options));
  const tools = (cwd: string, tool: string) =>
    Effect.gen(function* toolsGen() {
      catalog ??= readCatalog();
      const snapshot = catalog;
      const loaded = yield* Effect.promise(async () => await snapshot).pipe(
        Effect.flatten,
        Effect.mapError((why) => prompt({
          accepted: "a readable peons catalog",
          debug: DEBUG,
          did: "loaded the peons catalog",
          fix: "this session's peon tools may be older than the installed files. Try /reload or start a new session. Contributors: run pnpm test in joelhooks/peons",
          tag: "CatalogUnreadable",
          why: why.length > 240 ? `${why.slice(0, 239)}…` : why,
        })),
      );
      const config = tool === "peon_run" || tool === "peon_swarm" ? yield* fleetConfig : undefined;
      const hostEffect = connection(tool, config).pipe(Effect.map(({ host }) => host));
      return makeTools({ catalog: loaded, checkout: process.env.PEONS_CHECKOUT === "on", cwd, desk: deskName(process.env), files, host: hostEffect, peonTools: config?.researchTools ?? "off", reporter });
    });

  const execute = (name: keyof ReturnType<typeof makeTools>) => async (_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: { readonly cwd: string }) => {
    const exit = await Effect.runPromiseExit(
      tools(ctx.cwd, name).pipe(
        Effect.flatMap((made) => made[name](params)),
        Effect.catchTag("Prompt", (refused) => Effect.succeed<ToolOutput>({ data: { tag: refused.tag }, isError: true, text: refused.message })),
      ),
    );
    const out: ToolOutput = Exit.isSuccess(exit) ? exit.value : { data: { tag: "PeonsDefect" }, isError: true, text: `PeonsDefect: you called ${name}, and it failed because of an unexpected defect\nAccepted: a call the tool handles\nFix: report this to agent-graph/desk with the tool name and time\nDebug: ${Cause.pretty(exit.cause).split("\n")[0] ?? "no cause"}` };
    return { content: [{ text: out.text, type: "text" as const }], details: out.data, isError: out.isError };
  };


  pi.registerTool({
    annotations: { openWorldHint: false, readOnlyHint: true },
    description: "List the catalog peons (catalog.json: kind, model, cell-ready, runnable and digest), tool peons outside the catalog, and the work-type routes, with workflow step kinds, gates and failure policies.",
    execute: execute("peon_catalog"),
    label: "Peon catalog",
    name: "peon_catalog",
    parameters: Type.Object({}),
    promptSnippet: "peon_catalog: list catalog peons and work-type routes",
  });
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: `Run one peon on Mischief: { workType } or { peon: template@version }, with a brief (and the template's input docs) or an event. A think template compiles through think-template.ts and its verdict is decoded before the run counts as done. Returns a handle or a record at once. Idempotent on runId: the same runId returns the existing run. Watch it with peon_status. DeepSeek may read anything but secrets, customer data included; it never writes or judges customer text, and a stronger model checks what it finds before anyone acts. ${TOOL_ACCESS}`,
    execute: execute("peon_run"),
    label: "Peon run",
    name: "peon_run",
    parameters: RunJob,
    promptSnippet: "peon_run: run a cheap peon for a work type or template, idempotent on runId",
  });
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: `Start up to ${SWARM_MAX} peons per call, or ${DEEPSEEK_SWARM_MAX} if every job resolves to OpenCode Go DeepSeek (workType: "skim" or model: "deepseek" on a read-only profile). At about 300 provider requests/min, 500 jobs take minutes. DeepSeek only gathers, locates, extracts or summarizes; never use it for review or verdicts. DeepSeek may read anything but secrets, customer data included; it never writes or judges customer text, and a stronger model checks what it finds before anyone acts. Bare briefs default to research (Luna). For reviews or verdicts use workType: "review" (change-review@3, Opus 5.6 high) or a judge template. Pass briefs, jobs shaped like peon_run, or both, with shared defaults; job fields win. All jobs are checked before any submit. A server body refusal affects only that job; caller or host failures stop submission. Retry with the same swarmId and jobs to resume without starting jobs twice. Watch with peon_status({ swarmId }). ${TOOL_ACCESS}`,
    execute: execute("peon_swarm"),
    label: "Peon swarm",
    name: "peon_swarm",
    parameters: Type.Object({
      base: Type.Optional(Type.Object({ repo: Type.String(), sha: Type.String() })),
      // tools.ts owns the combined, route-dependent cap and explains refusals.
      briefs: Type.Optional(Type.Array(Type.String(), { description: "One peon per brief. Never include secrets." })),
      docs: Input.docs,
      jobs: Type.Optional(Type.Array(RunJob)),
      model: RouteModel,
      peon: Type.Optional(Type.String({ description: "Shared target: a runnable catalog template, like change-review@3" })),
      scope: Type.Optional(Type.Array(Type.String())),
      swarmId: Type.Optional(Type.String({ description: "Lowercase id, like drovr-dead-code-a. Default: a digest of the jobs" })),
      tools: ResearchTools,
      workType: Type.Optional(Type.String({ description: "Shared target work type. Default: research" })),
    }),
    promptSnippet: `peon_swarm: up to ${DEEPSEEK_SWARM_MAX} for all-DeepSeek gather/locate/extract/summarize (~300 provider requests/min; 500 take minutes), never review or verdicts; otherwise ${SWARM_MAX}. Watch with peon_status({ swarmId }).`,
  });
  pi.registerTool({
    annotations: { openWorldHint: true, readOnlyHint: true },
    description: "Inspect a peon or workflow run: its record (running, done, blocked, failed, refused), Mischief state, transitions, token line and doc sizes. Never doc contents. Swarm status makes one inspect call per run, and a second read for a run submitted without docs (up to 1,024 calls for a full wide swarm); poll a wide swarm every minute or so, not in a tight loop.",
    execute: execute("peon_status"),
    label: "Peon status",
    name: "peon_status",
    // One object, not a union: Claude-bridge sessions refuse non-object tool schemas at the first turn.
    // tools.ts still decodes exactly one of runId or swarmId.
    parameters: Type.Object({ runId: Type.Optional(Type.String()), swarmId: Type.Optional(Type.String()) }),
  });
  pi.registerTool({
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: "Abort a run or swarm. Abort is final; documents remain readable. Exactly one of runId or swarmId (including workflow leaf run IDs). Swarms stop only waiting-for-provider runs unless running: true. Started runs may finish anyway; unconfirmed stops need peon_status later.",
    execute: execute("peon_abort"),
    label: "Peon abort",
    name: "peon_abort",
    parameters: Type.Object({ reason: Type.Optional(Type.String({ description: "Reason for the record, cut at 200 characters" })), runId: Type.Optional(Type.String()), running: Type.Optional(Type.Boolean({ description: "With swarmId only: also request stops for started runs" })), swarmId: Type.Optional(Type.String()) }),
  });
  pi.registerTool({
    annotations: { destructiveHint: false, openWorldHint: true, readOnlyHint: false },
    description: "Read a finished run doc from this desk, defaulting to the run's frozen output. Returns text, SHA-256, byte count, and a short view and quote check for think verdicts. Docs over 60 KiB are saved under .peons/out/ without overwriting; only a preview is returned.",
    execute: execute("peon_read"),
    label: "Peon read",
    name: "peon_read",
    parameters: Type.Object({ doc: Type.Optional(Type.String()), runId: Type.String() }),
  });
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
    description: "Answer a blocked run by runId and messageId: an ask's reply as free text, or a judge escalation with one of its choices. Refused unless the run is awaiting exactly that message.",
    execute: execute("peon_answer"),
    label: "Peon answer",
    name: "peon_answer",
    parameters: Type.Object({ answer: Type.String(), messageId: Type.String(), runId: Type.String() }),
  });
  pi.registerTool({
    annotations: { openWorldHint: true, readOnlyHint: true },
    description: "Check an artifact against evidence: a run's artifact doc, or a file by path, against a claimed sha256. A think verdict also gets verifyQuotes: every quote must be an exact substring of the doc it cites. Commits go to packet_verify.",
    execute: execute("peon_verify"),
    label: "Peon verify",
    name: "peon_verify",
    parameters: Type.Object({ commit: Type.Optional(Type.String()), path: Type.Optional(Type.String()), runId: Type.Optional(Type.String()), sha256: Type.Optional(Type.String()) }),
  });
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false, readOnlyHint: false },
    description:
      'Compile a workflow of peon steps into one Mischief plan and write it as a versioned doc under .peons/workflows/<id>/v<version>.json. Definition: { schema: "peons.workflow.v1", id, version, desk, steps: [{ id, kind: "peon", template | workType, model?: "sol" | "luna" | "opus" | "claude-opus-5-5" | "claude-opus-5-6" | "deepseek", input: { text, from?: ["input" | earlier step id] for a {profile} step, docs?: { <template input>: "input" | earlier step id } for a templated step }, gate?: "verify" | "owner-approve", check?, failurePolicy?: "stop" }] }. opus means 5.6. Routes freeze now. Also accepts peons.workflow.v2 compositions with peon, digest-pinned v1 workflow, map and gather steps; see docs/workflow-v2.md. A v2 peon step or map peon task also accepts model. V2 writes a content-addressed definition.',
    execute: execute("workflow_define"),
    label: "Workflow define",
    name: "workflow_define",
    parameters: Type.Object({ workflow: Type.Unknown({ description: "A peons.workflow.v1 or peons.workflow.v2 definition" }) }),
  });
  pi.registerTool({
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true, readOnlyHint: false },
    description: `V1: submit one Mischief plan, idempotent on runId; watch with peon_status. V2: omit runId; reconcile the composition, submit only missing attempts, and re-call with identical input after leaves settle. Each v1 workflow leaf stays one plan with its gates intact. V2 writes a manifest before aborting resumable halts or submitting attempts. A replacement starts only after the old attempt is terminal; provider waits stay active. No background watcher starts. Pass live evidence in as docs; workflow steps do not get web or GitHub tools.`,
    execute: execute("workflow_run"),
    label: "Workflow run",
    name: "workflow_run",
    parameters: Type.Object({ runId: Type.Optional(Type.String({ description: "Required for v1; omit for v2 (attempt ids are content-derived)" })), workflow: Type.String({ description: "The path workflow_define returned" }), ...Input }),
  });

  const desk = deskOf(process.env);
  const boxes: string[] = [];
  if (desk !== undefined && Schema.is(PeonRequest.fields.desk)(desk) && enabled(CONFIG_PATH, desk)) {
    boxes.push("peon_box");
    pi.registerTool({
      description: "Small public coding job in a full-tools box with open internet. No secrets. run: repo, base SHA, brief, optional checks, model (opus default), memory (4g default). send: text (identical text replays). result: pass returned turn to guard against stale replies; lane defaults to jobId. close: landedHead on main or discard:true. result/close: checkout defaults to cwd.",
      execute: async (_id: string, params: unknown, _signal: AbortSignal | undefined, _update: unknown, ctx: { readonly cwd: string }) => await executeBox(params, ctx.cwd, desk, liveOptions("peon_box")),
      label: "Peon box", name: "peon_box",
      parameters: Type.Object({
        action: Type.String({ enum: ["run", "send", "result", "close"] }),
        base: Type.Optional(Type.String()), brief: Type.Optional(Type.String()), checkout: Type.Optional(Type.String()), checks: Type.Optional(Type.Array(Type.String())),
        discard: Type.Optional(Type.Literal(true)), jobId: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,22}$" }), landedHead: Type.Optional(Type.String()), lane: Type.Optional(Type.String()),
        memory: Type.Optional(Type.String({ enum: ["4g", "12g"] })), model: Type.Optional(Type.String({ enum: ["opus", "sol"] })),
        repo: Type.Optional(Type.String()), text: Type.Optional(Type.String()), turn: Type.Optional(Type.String()),
      }),
    });
  }
  const watches = registerWatchTools(pi, liveOptions, () => deskName(process.env));
  pi.on("session_start", () => {
    const active: readonly string[] = pi.getActiveTools();
    const on = new Set<string>(active);
    const inactive = [...PEON_TOOLS, ...watches, ...boxes].filter((name) => !on.has(name));
    if (inactive.length > 0) {
      pi.setActiveTools([...active, ...inactive]);
    }
  });
}
