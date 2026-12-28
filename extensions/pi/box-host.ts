import { Effect, Schema } from "effect";

import type { Prompt } from "../../src/compile.ts";
import { prompt } from "../../src/compile.ts";
import { deskRequired, missingDeskRefusal, serviceToken } from "./live-host.ts";
import type { LiveOptions } from "./live-host.ts";

export const refused = (why: string, fix: string, tag = "BoxRefused") => prompt({
  accepted: "a public coding job on an authorized Mischief box", debug: "see docs/peon-box.md", did: "called peon_box", fix, tag, why,
});

export type Method = "spawnPeon" | "promptPeon" | "inspectPeon" | "readPeonBundle" | "destroyPeon";
export type Call = (method: Method, input: object) => Promise<unknown>;

const Failure = Schema.Struct({
  bundleCode: Schema.optionalKey(Schema.String), code: Schema.optionalKey(Schema.String), error: Schema.optionalKey(Schema.String),
  httpStatus: Schema.optionalKey(Schema.Int), managerCode: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String), retryAt: Schema.optionalKey(Schema.Finite),
});
const retry = "repeat this exact call";
const inspect = "call result before retrying this exact call";
export const newTurn = "call send with changed text describing the failure; identical text replays the same turn";

// Never echo a raw service error. Reasons can include credentials or worker-controlled text.
const hints: readonly (readonly [RegExp, string, string])[] = [
  [/Unknown peon|BundleBoxMissing/iu, "no box matches that jobId for this desk", "check jobId or call run with a fresh jobId"],
  [/ReplicaPending/u, "waiting for the nightly session copy", "repeat close after verification"],
  [/already has pending|BundleBoxRunning|BundleBoxUnavailable/iu, "a turn or operation is still running", inspect],
  [/BundleBoxHibernated/u, "the box is hibernated", "call send to wake it and refresh the bundle, then result"],
  [/BundleMissing/u, "~/packet.bundle is missing", "call send to create the bundle, then result"],
  [/BundleTooLarge/u, "the bundle exceeds 5 MiB", "call send to shrink the change and rebuild the bundle"],
  [/BundleUnsafe|BundleNotRegular|BundleChanged/u, "the bundle is unsafe or changed during collection", "call send to recreate a regular file, then result"],
  [/rolling model request/iu, "the model request limit was reached", `wait at least a minute, then ${newTurn}`],
  [/SpendCap|daily/iu, "the daily model limit was reached", `after the daily reset, ${newTurn}`],
  [/disk|bytes free|ENOSPC/iu, "the box host lacks disk space", `ask the operator for space, then ${retry}`],
  [/BoxCapacity|CapacityFull/iu, "there is no room for another box", `wait for capacity, then ${retry}`],
  [/PromptFailed|timed out|time limit/iu, "the turn failed or hit its time limit", newTurn],
  [/different spawn|different input|different text|was destroyed/iu, "this jobId was already used", "repeat the original input or call run with a fresh jobId"],
  [/Custody|Mismatch/iu, "custody or landing proof did not verify", "check the landed commit and ask the operator to verify the archive before repeating close"],
];

const unlanded = (reason: string) => {
  // Match the entire ancestry diagnostic, never a ref embedded in a path or a longer list.
  const diagnostic = reason.replace(/^Box [a-z0-9-]+ destroy returned HTTP 409 \(WorkspaceUnlanded\)\. /u, "");
  const [message] = diagnostic.split(" Supply a verified landedHead");
  const main = '1 refs are not ancestors of landedHead: "refs/heads/main"';
  const details = diagnostic.split("Unlanded refs: ").at(1);
  if ((message === main || message === `${main}.`) && !diagnostic.includes("Unlanded paths:") && (details === undefined || details.startsWith("refs/heads/main. Retry destroyPeon"))) {
    return refused("only refs/heads/main in the box isn't part of the landed commit; usually that's its copy of main from the start (#1001)", "confirm the box commit is on main and keep the bundle, then call close with discard: true");
  }
  return refused("the box has work outside the landed commit", "call send to inspect the refs and changed files before closing");
};

export const fault = (reason: string, fallback: Prompt) => {
  if (reason.includes("WorkspaceUnlanded")) {return unlanded(reason);}
  const hint = hints.find(([pattern]) => pattern.test(reason));
  return hint === undefined ? fallback : refused(hint[1], hint[2]);
};

const destroyFailure = (status: number, info: typeof Failure.Type) => {
  if (info.code === "WorkspaceUnlanded" || info.managerCode === "WorkspaceUnlanded") {
    return unlanded(info.reason ?? "");
  }
  if (info.code === "ReplicaPending" || info.managerCode === "ReplicaPending") {
    return refused("the session copy is not verified yet", "repeat close after nightly verification", "ReplicaPending");
  }
  if (status === 504 || status === 524) {
    return refused("the box may have been closed", retry, "BoxConnectionLost");
  }
  return null;
};

const isRead = (method: Method) => method === "inspectPeon" || method === "readPeonBundle";
const unanswered = (method: Method) => refused(`no answer from ${method}; nothing changed`, retry, "BoxConnectionLost");
const unavailable = new Set([502, 503, 504, 524]);

const failure = (method: Method, status: number, body: unknown) => {
  if (missingDeskRefusal(status, body)) {return deskRequired();}
  if (status === 403) {return refused(`this desk lacks box rights for ${method} (403)`, `ask for the capability grant, then ${retry}`);}
  const info = Schema.is(Failure)(body) ? body : {};
  if (isRead(method) && (unavailable.has(status) || unavailable.has(info.httpStatus ?? status))) {return unanswered(method);}
  if (method === "destroyPeon") {
    const issue = destroyFailure(status, info);
    if (issue) {return issue;}
  }
  if (method === "promptPeon" && info.code === "IdleSuspendPending") {
    const wait = info.retryAt === undefined ? "once suspension finishes" : `in about ${Math.max(1, Math.ceil((info.retryAt - Date.now()) / 1000))} seconds`;
    return refused("the box is falling asleep; prompt not queued", `${retry} ${wait}`, "IdleSuspendPending");
  }
  const reason = [info.bundleCode, info.managerCode, info.code, info.reason, info.error].join(" ");
  if (method === "readPeonBundle" && (status === 404 || info.httpStatus === 404 || /both support readPeonBundle/u.test(reason)) && info.bundleCode === undefined && !/Unknown peon/iu.test(reason)) {
    return refused("Mischief may not know readPeonBundle yet (404)", "ask for matching Worker and box service releases, then call result");
  }
  return fault(reason, refused(`${method} returned HTTP ${status}`, method === "promptPeon" ? inspect : `check the service and grants, then ${retry}`));
};

const timeout = { destroyPeon: 600_000, inspectPeon: 60_000, promptPeon: 20_000, readPeonBundle: 60_000, spawnPeon: 600_000 };
const request = async (options: LiveOptions, method: Method, input: object) => {
  const signer = await Effect.runPromise(options.signer);
  const token = await serviceToken(signer, { aud: options.audience, lxm: `sh.mschf.mischief.${method}`, now: Math.floor(Date.now() / 1000) });
  try {
    const response = await options.fetch(new URL(`/${method}`, options.endpoint), {
      body: JSON.stringify(input), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout[method]),
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && body === null) {throw new Error("missing response");}
    return { body, response };
  } catch {
    if (isRead(method)) {throw unanswered(method);}
    if (method === "destroyPeon") {throw refused("destroyPeon lost its reply; the box may have been closed", retry, "BoxConnectionLost");}
    throw refused(`${method} lost its reply; it may have started`, inspect, "BoxConnectionLost");
  }
};

export const boxHost = (options: LiveOptions): Call => {
  const attempt = async (method: Method, input: object, until: number, retries: number): Promise<unknown> => {
    const { body, response } = await request(options, method, input);
    if (response.ok) {return body;}
    if (method === "promptPeon" && response.status !== 403 && Schema.is(Failure)(body) && body.code === "IdleSuspendPending" && body.retryAt !== undefined) {
      const delay = Math.max(100, body.retryAt - Date.now());
      if (retries > 0 && Date.now() + delay <= until) {
        await Effect.runPromise(Effect.sleep(delay));
        return await attempt(method, input, until, retries - 1);
      }
    }
    throw failure(method, response.status, body);
  };
  return async (method, input) => await attempt(method, input, Date.now() + 30_000, 4);
};
