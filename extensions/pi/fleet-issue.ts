// Files what breaks in peon runs on the fleet issue board, through the fleet-issue CLI, as the desk
// that started the run. A cell has no Rat King identity and no egress, so the desk reports for it.
//
// Two hooks, both on the run-host port, so every tool that reaches Mischief is covered (peon_run,
// peon_swarm, peon_status, peon_abort, peon_read, peon_verify, peon_answer, workflow_run):
// - run failures: a HostFailure from any capability, and a run Mischief reports failed, stuck or
//   amendment-refused;
// - friction: the entries a done run's output doc carries (src/friction.ts).
// The desk's own mistakes are not reports: prompt refusals never reach the port, and a submit 422
// (PlanRefused) is usually a reused runId, so the tool's record already tells the desk what to fix.
//
// Shared rules: the CLI is optional (a missing binary or a failed call is logged once per session and
// never breaks the tool); the same thing plus error files at most once per session; reports carry
// ids, statuses and error text only, never doc contents or the brief; nothing waits on the CLI.
import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import nodePath from "node:path";

import { Effect, Schema } from "effect";

import { FROZEN_DOC, Frozen, frozenInGoal } from "../../src/compile.ts";
import type { FrozenStep } from "../../src/compile.ts";
import { frictionOf } from "../../src/friction.ts";
import { frozenOf, stepOfKey } from "../../src/run-report.ts";
import type { RunReport } from "../../src/run-report.ts";
import { HostFailure } from "./host.ts";
import type { RunHostPort } from "./host.ts";

export interface Issue {
  readonly kind?: "service" | "tool" | "credential";
  readonly thing: string;
  readonly error: string;
  readonly doing: string;
  readonly workaround?: string;
  readonly tags: readonly string[];
  // peon:<runId>, passed as --for when the CLI supports it.
  readonly subject: string;
}

export type Exec = (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<{ readonly code: number; readonly out: string }>;

export interface ReporterDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly bin?: string;
  readonly clock?: () => number;
  readonly exec?: Exec;
  readonly log?: (line: string) => void;
}

export interface Reporter {
  readonly file: (issue: Issue, admissionUnavailable?: boolean) => void;
  // Resolves once every report started so far has finished; tests wait on it, tools never do.
  readonly settled: () => Promise<void>;
  // A new session: forget what was filed and whether the CLI failure was logged.
  readonly reset: () => void;
}

const bounded = (text: string, limit: number) => {
  const line = text.replaceAll(/\s+/gu, " ").trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`;
};

// Never rejects: a missing binary is code 127 (ENOENT), a timeout or signal is nonzero.
export const execCli: Exec = async (file, args, env) =>
  await Effect.runPromise(Effect.callback<{ readonly code: number; readonly out: string }>((resume) => {
    execFile(file, [...args], { env, maxBuffer: 256 * 1024, timeout: 30_000 }, (failed, stdout, stderr) => {
      const out = `${stdout}${stderr}`;
      resume(Effect.succeed(failed === null ? { code: 0, out } : { code: typeof failed.code === "number" ? failed.code : 127, out: out === "" ? failed.message : out }));
    });
  }));

const STATE_LOG = nodePath.join(process.env.XDG_STATE_HOME ?? nodePath.join(homedir(), ".local", "state"), "peons", "fleet-issue.log");

const appendLog = async (line: string) => {
  try {
    await mkdir(nodePath.dirname(STATE_LOG), { recursive: true });
    await appendFile(STATE_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging is best effort.
  }
};

export const logToState = (line: string) => {
  void appendLog(line);
};

// The calling desk's Rat King name: the name fleet-issue signs as.
export const reporterName = (env: NodeJS.ProcessEnv): string | undefined =>
  [env.RATKING_NAME, env.PEONS_DESK].find((name) => name !== undefined && name !== "" && name !== "off");

// --flag=value, so an error that starts with "-" is never read as a flag; "-" alone means stdin to
// fleet-issue, so it is quoted.
const flag = (name: string, value: string) => `--${name}=${value === "-" ? "'-'" : value}`;

// The most text each field sends. The session throttle keys on the bounded thing and error, so two
// errors that differ only past the bound are one report, as they are on the board.
export const LIMITS = { doing: 300, error: 1000, thing: 120, workaround: 300 } as const;
// At most this many reports per session; hitting it is logged once.
export const SESSION_CAP = 20;

export const throttleKey = (issue: Issue) => `${bounded(issue.thing, LIMITS.thing)}\n${bounded(issue.error, LIMITS.error)}`;

export const argvOf = (issue: Issue, as: string | undefined, withFor: boolean): string[] => [
  "report",
  ...(issue.kind === undefined ? [] : [flag("kind", issue.kind)]),
  flag("thing", bounded(issue.thing, LIMITS.thing)),
  flag("error", bounded(issue.error, LIMITS.error)),
  flag("doing", bounded(issue.doing, LIMITS.doing)),
  ...(issue.workaround === undefined ? [] : [flag("workaround", bounded(issue.workaround, LIMITS.workaround))]),
  ...issue.tags.map((tag) => flag("tag", tag)),
  ...(as === undefined ? [] : [flag("as", as)]),
  ...(withFor ? [flag("for", issue.subject)] : []),
];

export const makeReporter = (deps: ReporterDeps): Reporter & { readonly success: () => void } => {
  const clock = deps.clock ?? Date.now;
  let admissionSince: number | undefined;
  const success = () => {admissionSince = undefined;};
  const bin = deps.bin ?? "fleet-issue";
  const exec = deps.exec ?? execCli;
  const log = deps.log ?? logToState;
  const pending = new Set<Promise<void>>();
  let seen = new Set<string>();
  let logged = false;
  let capLogged = false;
  let forProbe: Promise<boolean> | null = null;
  const logOnce = (line: string) => {
    if (logged) {return;}
    logged = true;
    try {
      log(line);
    } catch {
      // A broken log is not the tool's problem either.
    }
  };
  // --for lands after --as; use it only once the CLI's help lists it.
  const probeFor = async () => {
    try {
      const { out } = await exec(bin, ["--help"], deps.env);
      return out.includes("--for");
    } catch {
      return false;
    }
  };
  const send = async (issue: Issue) => {
    try {
      forProbe ??= probeFor();
      const withFor = await forProbe;
      const { code, out } = await exec(bin, argvOf(issue, reporterName(deps.env), withFor), deps.env);
      if (code !== 0) {logOnce(`fleet-issue report failed (exit ${code}): ${bounded(out, 300)}. Further failures this session are not logged.`);}
    } catch (error) {
      logOnce(`fleet-issue report threw: ${error instanceof Error ? error.message : "unknown"}`);
    }
  };
  const track = async (issue: Issue) => {
    const sent = send(issue);
    pending.add(sent);
    await sent;
    pending.delete(sent);
  };
  return {
    file: (issue, admissionUnavailable) => {
      try {
        // One outage across capabilities and both codes. Waiting consumes no throttle slot.
        if (admissionUnavailable === true) {
          const now = clock();
          admissionSince ??= now;
          if (now - admissionSince < 15 * 60_000) {return;}
        }
        const key = admissionUnavailable === true ? "fleet-admission" : throttleKey(issue);
        if (seen.has(key)) {return;}
        if (seen.size >= SESSION_CAP) {
          if (!capLogged) {
            capLogged = true;
            log(`fleet-issue: ${SESSION_CAP} reports this session, the cap; further reports this session are dropped.`);
          }
          return;
        }
        seen.add(key);
        void track(admissionUnavailable === true && admissionSince !== undefined
          ? { ...issue, doing: `Unavailable since ${new Date(admissionSince).toISOString()}; ${issue.doing}` }
          : issue);
      } catch {
        logOnce("fleet-issue report could not start");
      }
    },
    reset: () => {
      success();
      seen = new Set();
      logged = false;
      capLogged = false;
      forProbe = null;
    },
    settled: async () => {
      await Promise.allSettled(pending);
    },
    success,
  };
};

// ---------------------------------------------------------------------------------------------
// What a run report or a host failure says should be filed.

const nameOfStep = (step: FrozenStep) =>
  step.template === null ? (step.route?.concept.replaceAll("_", "-") ?? "profile") : `${step.template.template}@${step.template.version}`;

const decodeFrozen = Schema.decodeUnknownOption(Frozen);
const seededRunId = (runId: string, goal: string | undefined, docs: Readonly<Record<string, Schema.Json>>): string | undefined => {
  const frozen = decodeFrozen(docs[FROZEN_DOC] ?? frozenInGoal(goal, runId));
  return frozen._tag === "Some" ? frozen.value.runId : undefined;
};

// Mischief statuses that mean the run broke on Mischief's side. aborted is a deliberate stop, and
// envelope-exceeded is the desk's own budget.
const BROKEN = new Set<RunReport["status"]>(["failed", "stuck", "amendment-refused"]);

export const issuesOfReport = (report: RunReport, tool: string): readonly Issue[] => {
  const frozen = frozenOf(report);
  if (frozen === null) {return [];}
  const final = frozen.steps[frozen.final] ?? Object.values(frozen.steps)[0];
  if (final === undefined) {return [];}
  const subject = `peon:${frozen.runId}`;
  const doing = `${tool} ${subject}`;
  if (BROKEN.has(report.status)) {
    const first = report.failures?.[0];
    const stepKey = first === undefined ? frozen.final : stepOfKey(first.key, report.planId);
    const step = frozen.steps[frozen.states[stepKey.split(".")[0] ?? stepKey] ?? ""] ?? final;
    const error = report.status === "failed" && first !== undefined ? first.reason : `run ${report.status} at ${report.value ?? "no state"}${first === undefined ? "" : `: ${first.reason}`}`;
    return [{ doing, error, kind: "service", subject, tags: ["peons", "mischief"], thing: `peon ${nameOfStep(step)}` }];
  }
  if (report.status !== "done" || report.value === "rejected") {return [];}
  const names = [...new Set([frozen.writes, ...Object.keys(frozen.steps)])].filter((name) => name !== FROZEN_DOC && Object.hasOwn(report.docs, name));
  return names.flatMap((name) => {
    const step = frozen.steps[name] ?? final;
    return frictionOf(report.docs[name]).map((entry): Issue => ({ doing: `${doing} (peon ${nameOfStep(step)} worked around it)`, error: entry.error, subject, tags: ["peons", "friction"], thing: entry.thing, workaround: entry.workaround }));
  });
};

const REFUSED = /refused the call|non-JSON|outside the|does not declare/u;

export const issueOfFailure = (failure: HostFailure, capability: string, tool: string, runId: string): Issue => {
  const [first = failure.message] = failure.message.split("\n");
  const tag = first.split(":")[0] ?? "";
  const subject = `peon:${runId}`;
  const doing = `${tool} ${subject}`;
  if (tag !== "HostFailure") {return { doing, error: first, kind: "credential", subject, tags: ["peons"], thing: "peons desk identity" };}
  const called = /called Mischief (?<capability>\w+)/u.exec(first)?.groups?.capability ?? capability;
  return { doing, error: first, kind: "service", subject, tags: REFUSED.test(first) ? ["peons", "mischief"] : ["peons"], thing: `Mischief ${called}` };
};

export interface Observers {
  readonly report: (report: RunReport) => void;
  readonly failure: (failure: HostFailure, capability: string, runId: string) => void;
}

export const observersFor = (reporter: Reporter, tool: string): Observers => ({
  failure: (failure, capability, runId) => {
    if (failure.message.startsWith("DeskUnset:") || failure.message.startsWith("MischiefPaused:") || (capability === "abortRun" && failure.timedOut === true)) {return;}
    reporter.file(issueOfFailure(failure, capability, tool, runId), failure.admissionUnavailable);
  },
  report: (report) => {
    for (const issue of issuesOfReport(report, tool)) {reporter.file(issue);}
  },
});

const safely = (observe: () => void) => Effect.sync(() => {
  try {
    observe();
  } catch {
    // Reporting must never fail a tool.
  }
});

// Wraps a run host so every report it returns and every HostFailure it raises is observed. The
// observers never change what the tool sees: they run synchronously, catch their own errors, and the
// CLI call they start is not awaited.
export const reportingHost = (host: RunHostPort, observers: Observers): RunHostPort => {
  const seen = <E>(capability: string, runId: string) => <A extends RunReport, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tap((report) => safely(() => {observers.report(report);})),
      Effect.tapError((raised) => (raised instanceof HostFailure ? safely(() => {observers.failure(raised, capability, runId);}) : Effect.void)),
    );
  return {
    abort: (runId, supersededBy, reason) => host.abort(runId, supersededBy, reason).pipe(seen("abortRun", runId)),
    answer: (runId, reply) => host.answer(runId, reply).pipe(seen("answerRun", runId)),
    deliver: (line) => host.deliver(line).pipe(seen("deliverReply", line.runId ?? "unknown")),
    inspect: (runId) => host.inspect(runId).pipe(seen("inspectRun", runId)),
    read: (runId) => host.read(runId).pipe(
      Effect.tapError((raised) => (raised instanceof HostFailure ? safely(() => {observers.failure(raised, "readRun", runId);}) : Effect.void)),
    ),
    submit: (runId, plan, docs) => host.submit(runId, plan, docs).pipe(seen("submitPlan", seededRunId(runId, plan.goal, docs) ?? runId)),
  };
};
