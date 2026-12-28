// The run host the tools drive: submitPlan, inspectRun, readRun, abortRun, deliverReply
// (an ask's reply) and answerRun (a judge escalation's choice).
// The live adapter speaks them over HTTP; tests use an in-memory host. Durability, visits and
// idempotency on runId belong to Mischief; the port only carries calls.
import { Effect, Schema } from "effect";

import { FROZEN_DOC, frozenInGoal, prompt } from "../../src/compile.ts";
import type { MischiefSubmission } from "../../src/compile.ts";
import type { ReplyLine, RunRecord, RunReport } from "../../src/run-report.ts";

export class UnknownRun extends Schema.TaggedError<UnknownRun, { readonly brand: unique symbol }>()("UnknownRun", { runId: Schema.String }) {}

export class PlanRefused extends Schema.TaggedError<PlanRefused, { readonly brand: unique symbol }>()("PlanRefused", { errors: Schema.Array(Schema.String) }) {}

export class ReplyRefused extends Schema.TaggedError<ReplyRefused, { readonly brand: unique symbol }>()("ReplyRefused", { reason: Schema.String, replyTo: Schema.String }) {}

export class AnswerRefused extends Schema.TaggedError<AnswerRefused, { readonly brand: unique symbol }>()("AnswerRefused", { reason: Schema.String, runId: Schema.String }) {}

// A transport or protocol failure, already phrased as a 4-line prompt.
export class HostFailure extends Schema.TaggedError<HostFailure, { readonly brand: unique symbol }>()("HostFailure", {
  admissionUnavailable: Schema.optionalKey(Schema.Boolean),
  message: Schema.String,
  // The worker knows this caller but does not grant it this capability.
  notGranted: Schema.optionalKey(Schema.Boolean),
  // The client deadline elapsed; dispatch or execution may already have happened.
  timedOut: Schema.optionalKey(Schema.Boolean),
}) {}

export interface RunHostPort {
  readonly abort: (runId: string, supersededBy: string | undefined, reason: string) => Effect.Effect<RunReport, UnknownRun | HostFailure>;
  readonly submit: (runId: string, plan: MischiefSubmission, docs: Readonly<Record<string, Schema.Json>>) => Effect.Effect<RunReport, PlanRefused | HostFailure>;
  readonly inspect: (runId: string) => Effect.Effect<RunReport, UnknownRun | HostFailure>;
  readonly read: (runId: string) => Effect.Effect<RunRecord, UnknownRun | HostFailure>;
  readonly deliver: (line: ReplyLine) => Effect.Effect<RunReport, ReplyRefused | HostFailure>;
  readonly answer: (runId: string, reply: string) => Effect.Effect<RunReport, AnswerRefused | UnknownRun | HostFailure>;
}

const readLost = (runId: string) =>
  new HostFailure({ message: prompt({ accepted: "a Mischief worker that reads back every run it reports", debug: "read recordedHost in extensions/pi/host.ts in joelhooks/peons", did: "called Mischief readRun", fix: "retry the same call", tag: "HostFailure", why: `the worker reported run ${runId} but readRun does not know it` }).message });

// A run submitted with no docs keeps its frozen record in its plan's goal. This puts the record back in
// the docs of every report such a run returns, on this side only, so readers find it in one place. A
// report that has the doc costs no extra call, and a goal without a valid record leaves the report as
// it was. Only inspect may call readRun: a reply or an answer must not fail after Mischief took it.
export const recordedHost = (host: RunHostPort): RunHostPort => {
  const records = new Map<string, Schema.Json>();
  const remember = (runId: string, goal: string | undefined) => {
    const record = frozenInGoal(goal, runId);
    if (record !== undefined) {records.set(runId, record);}
  };
  const recorded = (report: RunReport): RunReport => {
    const record = records.get(report.runId);
    return record === undefined || Object.hasOwn(report.docs, FROZEN_DOC) ? report : { ...report, docs: { ...report.docs, [FROZEN_DOC]: record } };
  };
  return {
    abort: (runId, supersededBy, reason) => host.abort(runId, supersededBy, reason).pipe(Effect.map(recorded)),
    answer: (runId, reply) => host.answer(runId, reply).pipe(Effect.map(recorded)),
    deliver: (line) => host.deliver(line).pipe(Effect.map(recorded)),
    inspect: (runId) => host.inspect(runId).pipe(Effect.flatMap((report) => {
      if (Object.hasOwn(report.docs, FROZEN_DOC) || records.has(runId)) {return Effect.succeed(recorded(report));}
      return host.read(runId).pipe(
        Effect.map(({ plan }) => {
          remember(runId, plan.goal);
          return recorded(report);
        }),
        // Not UnknownRun: submitOnce would take that for a run it may submit.
        Effect.catchTag("UnknownRun", () => Effect.fail(readLost(runId))),
        // Mischief grants readRun apart from inspectRun. A caller with only inspectRun keeps its plain report.
        Effect.catchTag("HostFailure", (failure) => (failure.notGranted === true ? Effect.succeed(report) : Effect.fail(failure))),
      );
    })),
    read: host.read,
    submit: (runId, plan, docs) => host.submit(runId, plan, docs).pipe(Effect.map((report) => {
      remember(runId, plan.goal);
      return recorded(report);
    })),
  };
};
