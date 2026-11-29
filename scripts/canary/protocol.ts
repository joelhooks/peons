import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { Effect, Schema } from "effect";

import { leasedSigner, liveEnv, serviceToken } from "../../extensions/pi/live-host.ts";
import { ExportReceipt } from "./receipt.ts";

export const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
export const PeonId = Schema.String.check(Schema.isPattern(/^canary-e-[a-f0-9]{24}$/u));
export const Workspace = Schema.Struct({ repo: Schema.Literal("joelhooks/peons"), sha: Sha });
const Settings = Schema.fromJsonString(Schema.Struct({ mischiefHost: Schema.optionalKey(Schema.String) }));
const Inspection = Schema.Struct({
  exportReceipt: Schema.optionalKey(Schema.Struct({ ...ExportReceipt.fields, replicaState: Schema.optionalKey(Schema.Literals(["pending", "verified"])) })),
  pending: Schema.optionalKey(Schema.NullOr(Schema.Struct({ kind: Schema.String, requestId: Schema.String }))),
  peonId: PeonId,
  state: Schema.Literals(["spawned", "attaching", "running", "idle", "suspended", "hibernated", "destroyed"]),
});
const Report = Schema.Struct({
  ...Inspection.fields,
  fault: Schema.NullOr(Schema.String),
  lastTurn: Schema.NullOr(Schema.Struct({
    exit: Schema.Int, model: Schema.String, output: Schema.String, toolCalls: Schema.Array(Schema.String),
  })),
  resolvedTemplate: Schema.Struct({ model: Schema.Literal("opus"), tools: Schema.Literal("all"), workspace: Workspace }),
});
const Destroyed = Schema.Struct({
  exportReceipt: Schema.Struct({ ...ExportReceipt.fields, replicaState: Schema.Literal("verified") }),
  peonId: PeonId,
  state: Schema.Literal("destroyed"),
});
const ReplicaPending = Schema.TaggedStruct("PeonRefused", { code: Schema.Literal("ReplicaPending"), reason: Schema.String });

type RunMethod = "spawnPeon" | "promptPeon";
type Method = RunMethod | "inspectPeon" | "destroyPeon";
export type Disposition = { discardWorkspace: true } | { landedHead: string };
export interface RunBox {
  inspect: (peonId: string) => Promise<typeof Inspection.Type>;
  report: (method: RunMethod, input: unknown) => Promise<typeof Report.Type>;
}
export type DestroyReply =
  | { kind: "replica-pending"; status: 422; raw: string }
  | { kind: "destroyed"; status: 200; raw: string; receipt: typeof Destroyed.Type.exportReceipt };

export const destroyReply = (response: { status: number; raw: string }, peonId: string): DestroyReply => {
  const { raw, status } = response;
  const body: unknown = JSON.parse(raw);
  if (status === 422 && Schema.is(ReplicaPending)(body)) {
    return { kind: "replica-pending", raw, status };
  }
  if (status === 200) {
    const destroyed = Schema.decodeUnknownSync(Destroyed)(body);
    if (destroyed.peonId !== peonId) {
      throw new Error("Destroy response names a different peon.");
    }
    return { kind: "destroyed", raw, receipt: destroyed.exportReceipt, status };
  }
  throw new Error(`destroyPeon HTTP ${status}: ${raw}`);
};

const request = async (url: URL, token: string, input: unknown) => {
  const response = await fetch(url, {
    body: JSON.stringify(input),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(600_000),
  });
  return { ok: response.ok, raw: await response.text(), status: response.status };
};

export const worker = async () => {
  const config = (process.env.MISCHIEF_HOST ?? "") === "" ? Schema.decodeSync(Settings)(
    await readFile(path.join(homedir(), ".config", "peons", "config.json"), "utf-8"),
  ) : {};
  const env = liveEnv(process.env, "canary-e", config);
  if (!("endpoint" in env)) {
    throw new Error(env.message);
  }
  const injected = process.env.CANARY_CALLER_IDENTITY;
  const sign = injected === undefined ? leasedSigner(env.secretName) : leasedSigner(env.secretName, () => Effect.succeed(injected));
  const call = async (method: Method, input: unknown) => {
    const signer = await Effect.runPromise(sign);
    const token = await serviceToken(signer, { aud: env.audience, lxm: `sh.mschf.mischief.${method}`, now: Math.floor(Date.now() / 1000) });
    return await request(new URL(`/${method}`, env.endpoint), token, input);
  };
  const checked = async (method: Exclude<Method, "destroyPeon">, input: unknown) => {
    const response = await call(method, input);
    if (!response.ok) {
      throw new Error(`${method} HTTP ${response.status}: ${response.raw}`);
    }
    const body: unknown = JSON.parse(response.raw);
    return body;
  };
  const run: RunBox = {
    inspect: async peonId => Schema.decodeUnknownSync(Inspection)(await checked("inspectPeon", { peonId })),
    report: async (method, input) => Schema.decodeUnknownSync(Report)(await checked(method, input)),
  };
  return {
    destroy: async (input: Disposition & { peonId: string; requestId: string }) => destroyReply(await call("destroyPeon", input), input.peonId),
    run,
  };
};
