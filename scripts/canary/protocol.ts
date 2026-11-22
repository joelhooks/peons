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
const Report = Schema.Struct({
  fault: Schema.NullOr(Schema.String),
  lastTurn: Schema.NullOr(Schema.Struct({
    exit: Schema.Int, model: Schema.String, output: Schema.String, toolCalls: Schema.Array(Schema.String),
  })),
  pending: Schema.optionalKey(Schema.NullOr(Schema.Struct({ kind: Schema.String, requestId: Schema.String }))),
  peonId: PeonId,
  resolvedTemplate: Schema.Struct({ model: Schema.Literal("opus"), tools: Schema.Literal("all"), workspace: Workspace }),
  state: Schema.String,
});
const Destroyed = Schema.Struct({
  exportReceipt: Schema.Struct({ ...ExportReceipt.fields, replicaState: Schema.Literal("verified") }),
  peonId: PeonId,
  state: Schema.Literal("destroyed"),
});
const BoxError = Schema.Struct({ error: Schema.Struct({ code: Schema.String, message: Schema.String }) });
const BoxExport = Schema.Struct({ exportReceipt: ExportReceipt, state: Schema.Literals(["hibernated", "suspended"]) });

type Method = "spawnPeon" | "promptPeon" | "hibernatePeon" | "inspectPeon" | "destroyPeon";

const request = async (url: URL, token: string, input: unknown) => {
  const response = await fetch(url, {
    body: JSON.stringify(input),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(600_000),
  });
  const body: unknown = await response.json();
  return { body, ok: response.ok, status: response.status };
};

export const worker = async () => {
  const config = (process.env.MISCHIEF_HOST ?? "") === "" ? Schema.decodeSync(Settings)(
    await readFile(path.join(homedir(), ".config", "peons", "config.json"), "utf-8"),
  ) : {};
  const env = liveEnv(process.env, "canary-e", config);
  if (!("endpoint" in env)) {
    throw new Error(env.message);
  }
  const sign = leasedSigner(env.secretName);
  const call = async (method: Method, input: unknown) => {
    const signer = await Effect.runPromise(sign);
    const token = await serviceToken(signer, { aud: env.audience, lxm: `sh.mschf.mischief.${method}`, now: Math.floor(Date.now() / 1000) });
    const response = await request(new URL(`/${method}`, env.endpoint), token, input);
    if (!response.ok) {
      throw new Error(`${method} HTTP ${response.status}: ${JSON.stringify(response.body)}`);
    }
    return response.body;
  };
  return {
    destroy: async (input: { peonId: string; landedHead: string; requestId: string }) => Schema.decodeUnknownSync(Destroyed)(await call("destroyPeon", input)),
    report: async (method: Exclude<Method, "destroyPeon">, input: unknown) => Schema.decodeUnknownSync(Report)(await call(method, input)),
  };
};

export const exporter = () => {
  const endpoint = process.env.MISCHIEF_BOX_URL;
  const key = process.env.MISCHIEF_BOX_KEY;
  if (endpoint === undefined || endpoint === "" || key === undefined || key === "") {
    throw new Error("Export needs the approved manager origin and bearer injected as MISCHIEF_BOX_URL and MISCHIEF_BOX_KEY. Stop; do not bypass the manager.");
  }
  const origin = new URL(endpoint);
  if (!["http:", "https:"].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
    throw new Error("MISCHIEF_BOX_URL must be an HTTP(S) origin without credentials, query or path.");
  }
  const send = async (peon: string) => await request(new URL(`/v1/boxes/${peon}/export`, origin), key, {});
  return {
    dry: async (peon: string) => {
      if (process.env.CANARY_CUSTODY_OFF !== "1") {
        throw new Error("Dry export needs operator confirmation that custody is disabled; export can write when it is enabled.");
      }
      const response = await send(peon);
      const result = Schema.decodeUnknownOption(BoxError)(response.body);
      if (response.status !== 503 || result._tag !== "Some" || result.value.error.code !== "CustodyMissing") {
        throw new Error(`Expected CustodyMissing, got HTTP ${response.status}: ${JSON.stringify(response.body)}`);
      }
      return { refusal: response.body, status: response.status };
    },
    live: async (peon: string) => {
      const response = await send(peon);
      if (!response.ok) {
        throw new Error(`Export HTTP ${response.status}: ${JSON.stringify(response.body)}`);
      }
      return Schema.decodeUnknownSync(BoxExport)(response.body).exportReceipt;
    },
  };
};
