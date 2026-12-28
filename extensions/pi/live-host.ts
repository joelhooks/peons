// The live run host: Mischief's capabilities over HTTP, each call signed as the calling desk. The
// protocol matches agent-graph-desk's prototype/src/shadow/remote.ts: POST /<capability> with a JSON
// body and an ES256 service token whose iss is the desk's DID, aud the Mischief worker and lxm
// sh.mschf.mischief.<capability>. The signing is WebCrypto, low-S normalised as Rat King's
// envelope/es256 does, because @rat-king/mailbox-client is not a dependency here.
//
// The desk's identity is leased from agent-secrets by name (PEONS_IDENTITY_SECRET) on first use and
// held in memory for at most ten minutes. Its value is never logged or returned.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";

import { Effect, Result, Schema } from "effect";

import { Prompt, prompt } from "../../src/compile.ts";
import { deskOf } from "../../host-watch/cli.ts";
import { looksLikeCredential } from "../../host-watch/core.ts";
import { RunRecord, RunReport } from "../../src/run-report.ts";
import { AnswerRefused, HostFailure, PlanRefused, ReplyRefused, UnknownRun } from "./host.ts";
import { BodyRefused, bodyRefusal } from "./submission.ts";
import type { RunHostPort } from "./host.ts";
import { ArmAck, MutationAck, WatchList, WatchRefused, WatchStatus } from "./watch-contract.ts";
import type { WatchHostPort } from "./watch-contract.ts";

export const DEFAULT_AUDIENCE = "did:web:mischief.worker.pi.ratking-fleet.invalid#mischief";
const DEBUG = "read extensions/pi/live-host.ts in joelhooks/peons";

const Endpoint = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
    } catch {
      return false;
    }
  }),
);

const PrivateJwk = Schema.Struct({ crv: Schema.Literal("P-256"), d: Schema.String, kty: Schema.Literal("EC"), x: Schema.String, y: Schema.String });
export const Identity = Schema.Struct({ agreement: PrivateJwk, did: Schema.String.check(Schema.isPattern(/^did:web:/u)), signing: PrivateJwk });

export interface Signer {
  readonly did: string;
  readonly key: CryptoKey;
}

export const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

const P256_ORDER = 0xff_ff_ff_ff_00_00_00_00_ff_ff_ff_ff_ff_ff_ff_ff_bc_e6_fa_ad_a7_17_9e_84_f3_b9_ca_c2_fc_63_25_51n;
const scalar = (bytes: Uint8Array) => BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
const scalarBytes = (value: bigint) => Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));

export const lowS = (signature: Uint8Array) => {
  const s = scalar(signature.subarray(32));
  return Uint8Array.from([...signature.subarray(0, 32), ...scalarBytes(s > P256_ORDER / 2n ? P256_ORDER - s : s)]);
};

export const serviceToken = async (signer: Signer, claims: { readonly aud: string; readonly lxm: string; readonly now: number }) => {
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: "#atproto", typ: "JWT" })));
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ aud: claims.aud, exp: claims.now + 60, iat: claims.now, iss: signer.did, jti: randomUUID(), lxm: claims.lxm })));
  const signature = new Uint8Array(await crypto.subtle.sign({ hash: "SHA-256", name: "ECDSA" }, signer.key, new TextEncoder().encode(`${header}.${payload}`)));
  return `${header}.${payload}.${base64url(lowS(signature))}`;
};

const failure = (did: string, why: string, fix: string) =>
  new HostFailure({ message: prompt({ accepted: "a Mischief worker that answers its capability schema", debug: DEBUG, did, fix, tag: "HostFailure", why }).message });

const Declared = Schema.Union([
  Schema.TaggedStruct("UnknownRun", { runId: Schema.String }),
  Schema.TaggedStruct("PlanRefused", { errors: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("ReplyRefused", { reason: Schema.String, replyTo: Schema.String }),
  Schema.TaggedStruct("AnswerRefused", { reason: Schema.String, runId: Schema.String }),
]);
const decodeDeclared = Schema.decodeUnknownOption(Declared);
const decodeReport = Schema.decodeUnknownResult(RunReport);
const decodeRecord = Schema.decodeUnknownResult(RunRecord);

export interface LiveOptions {
  readonly endpoint: string;
  readonly audience: string;
  readonly signer: Effect.Effect<Signer, Prompt>;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
}

const unexpected = (name: string) => (error: { readonly _tag: string }) => Effect.fail(failure(`called Mischief ${name}`, `the worker answered ${error._tag}, which ${name} does not declare`, "retry the same call"));

const decodeHttpRefusal = Schema.decodeUnknownOption(Schema.Struct({
  _tag: Schema.optionalKey(Schema.Unknown),
  code: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.Unknown),
  reason: Schema.optionalKey(Schema.Unknown),
}));

const asText = (value: unknown) => typeof value === "string" && value.trim() !== "" ? value : undefined;
const opaqueCredential = /[A-Za-z0-9+/_-]{24,}|\beyJ[A-Za-z0-9_-]{7,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/u;
// These exact wire constants are known labels, not reflected opaque values.
const safeLongLabels = new Set(["FleetDirectoryUnconfirmed", "FleetKeyRefreshCoolingDown", "SandboxTemplatesDeskOnly", "FleetCredentialScanLimit"]);
const sensitiveRefusalText = (text: string, token: string) => text.includes(token) || opaqueCredential.test(text) || looksLikeCredential(text);
const refusalHint = (reported: ReadonlySet<string | undefined>) => {
  if (reported.has("UnknownRun")) {return "that run ID isn't yours, or doesn't exist";}
  if (reported.has("NotRegistered") || reported.has("UnknownCaller")) {return "make sure your Rat King name is registered (ratking status), then ask peons/desk";}
  if (reported.has("NotGranted")) {return "ask peons/desk to check this caller's capability grant";}
  return "ask peons/desk to check why Mischief could not authenticate this request";
};

const refusalDetails = (name: string, body: unknown, token: string) => {
  const decoded = decodeHttpRefusal(body);
  const fields = decoded._tag === "Some" ? decoded.value : {};
  const error = asText(fields.error);
  const reason = asText(fields.message) ?? asText(fields.reason);
  // Mischief's capability errors use _tag; its HTTP admission layer also uses code/error.
  const tag = asText(fields._tag) ?? (reason !== undefined || (error !== undefined && safeLongLabels.has(error)) ? error : undefined);
  const code = typeof fields.code === "number" && Number.isFinite(fields.code) ? String(fields.code) : asText(fields.code);
  const message = name === "submitPlan" ? undefined : reason ?? error;
  const labels = [...new Set([tag, code])].filter((label): label is string => label !== undefined && (
    safeLongLabels.has(label)
    || (/^[A-Za-z0-9_.-]{1,40}$/u.test(label) && !sensitiveRefusalText(label, token))
  ));
  if (message !== undefined && !labels.includes(message)) {
    labels.push(sensitiveRefusalText(message, token) ? "[refusal details withheld: possible credential]" : message);
  }
  const detail = labels.join(": ");
  const preview = detail.length > 300 ? `${detail.slice(0, 299)}…` : detail;
  return { code, preview, reported: new Set([tag, code, error]) };
};

export const deskRequired = () => prompt({
  accepted: "a registered Rat King desk name (project/row)",
  debug: DEBUG,
  did: "called a Mischief tool",
  fix: "ask a desk to run the job, or start this session through Muster with a name of its own",
  tag: "DeskUnset",
  why: "this session has no desk name (project/row), so it can't start or read peons; nothing was started",
});

export const missingDeskRefusal = (status: number, body: unknown) => {
  if (status !== 401) {return false;}
  const decoded = decodeHttpRefusal(body);
  return decoded._tag === "Some" && [decoded.value.error, decoded.value.message, decoded.value.reason].some((field) =>
    typeof field === "string" && field.startsWith("fleet admission requires a project and row in the Rat King Pi DID template"));
};

const authRefused = (name: string, status: number, body: unknown, token: string) => {
  if (missingDeskRefusal(status, body)) {return new HostFailure({ message: deskRequired().message });}
  const { preview, reported } = refusalDetails(name, body, token);
  const { message: text } = failure(`called Mischief ${name}`, `the worker refused the call (HTTP ${status})${preview === "" ? "" : `: ${preview}`}`, refusalHint(reported));
  return new HostFailure({ message: text, ...(status === 403 && reported.has("NotGranted") ? { notGranted: true } : {}) });
};

// Error pages can be large or streamed without Content-Length. Only parse a complete,
// small JSON body; any read or decode failure leaves the original HTTP error intact.
const readFailureBody = async (response: Response): Promise<unknown> => {
  if (response.body === null) {return null;}
  const bytes = new Uint8Array(16 * 1024);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > bytes.length) {return null;}
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
};

const retry = (name: string) => name.endsWith("Watch") || name === "listWatches"
  ? "repeat the same call with the same requestId if supplied"
  : "repeat the same call with the same run or swarm ID";

const serverFailure = (name: string, response: Response, body: unknown, token: string) => {
  const { code, preview } = refusalDetails(name, body, token);
  const { status } = response;
  const did = `called Mischief ${name}`;
  const reason = `the worker failed (HTTP ${status})`;
  // worker-handler.ts sends { code?, error: reason } and a Retry-After header.
  // An uncoded outage may have happened after dispatch, regardless of the prose.
  const admission = status === 503 && (code === "FleetDirectoryUnconfirmed" || code === "FleetAdmissionUnavailable");
  const header = status === 503 ? response.headers.get("Retry-After") : null;
  const seconds = header !== null && /^[0-9]{1,5}$/u.test(header) ? Number(header) : 0;
  const delay = seconds > 0 && seconds <= 86_400 ? `${seconds} second${seconds === 1 ? "" : "s"}` : null;
  // Watch reads are read-only and mutations are idempotent (Mischief watches/capabilities.ts).
  const watch = name.endsWith("Watch") || name === "listWatches";
  if (admission) {
    const { message } = failure(did, `Mischief temporarily couldn't check callers against Rat King (HTTP 503: ${code}). Nothing was started or changed by this call`, `wait ${delay ?? "a few minutes"}, then ${retry(name)}`);
    return new HostFailure({ admissionUnavailable: true, message });
  }
  const safe = watch || name === "inspectRun" || name === "readRun" || name === "submitPlan";
  const fix = delay === null ? "check Mischief worker health and retry the same call" : `wait ${delay}, then ${safe ? "it's safe to " : ""}${retry(name)}`;
  return failure(did, preview === "" ? reason : `${reason}: ${preview}`, fix);
};

const signedCapability = (options: LiveOptions) => {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  return (name: string, input: unknown) =>
    Effect.gen(function* callGen() {
      const did = `called Mischief ${name}`;
      const signer = yield* options.signer.pipe(Effect.mapError((refusal) => new HostFailure({ message: refusal.message })));
      const token = yield* Effect.tryPromise({
        catch: () => failure(did, "the desk's signing key could not sign a service token", "lease the desk identity again and retry the call"),
        try: async () => await serviceToken(signer, { aud: options.audience, lxm: `sh.mschf.mischief.${name}`, now: now() }),
      });
      const timeout = AbortSignal.timeout(15_000);
      const response = yield* Effect.tryPromise({
        catch: (error) => {
          if (!timeout.aborted && !(error instanceof Error && error.name === "TimeoutError")) {return failure(did, "the request did not reach the worker", "check MISCHIEF_HOST and the tailnet connection, then retry the same call");}
          const fix = ["abortRun", "answerRun", "deliverReply"].includes(name) ? "check first with peon_status with the run or swarm ID before repeating the call" : retry(name);
          return new HostFailure({ message: failure(did, "the worker didn't answer within 15 seconds; the call may or may not have been carried out", fix).message, timedOut: true });
        },
        try: async (signal) =>
          await options.fetch(new URL(`/${name}`, options.endpoint), {
            body: JSON.stringify(input),
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([signal, timeout]),
          }),
      });
      if (response.status >= 500) {
        const body = yield* Effect.tryPromise(async () => await readFailureBody(response)).pipe(Effect.orElseSucceed(() => null));
        return yield* serverFailure(name, response, body, token);
      }
      if (response.status === 401 || response.status === 403 || response.status === 413) {
        const refusalBody = yield* Effect.tryPromise(async (): Promise<unknown> => await response.json()).pipe(Effect.orElseSucceed(() => null));
        const refused = name === "submitPlan" ? bodyRefusal(response.status, refusalBody) : null;
        if (refused !== null) {return { body: refused, ok: false, status: response.status };}
        if (response.status === 413) {return yield* httpRefused(name, response.status);}
        return yield* authRefused(name, response.status, refusalBody, token);
      }
      const body: unknown = yield* Effect.tryPromise({
        catch: () => failure(did, `the worker returned non-JSON (HTTP ${response.status})`, "check that MISCHIEF_HOST points at a Mischief worker"),
        try: async (): Promise<unknown> => await response.json(),
      });
      return { body, ok: response.ok, status: response.status };
    });
};

const httpRefused = (name: string, status: number) =>
  failure(`called Mischief ${name}`, `the worker refused the call (HTTP ${status})`, "inspect the worker version and capability projection");

export const liveRunHost = (options: LiveOptions): RunHostPort => {
  const send = signedCapability(options);
  const answered = (name: "submitPlan" | "inspectRun" | "readRun" | "deliverReply" | "answerRun" | "abortRun", input: unknown) =>
    Effect.gen(function* answeredGen() {
      const { body, ok, status } = yield* send(name, input);
      if (!ok) {
        if (body instanceof BodyRefused) {return yield* body;}
        const declared = decodeDeclared(body);
        if (declared._tag === "Some") {
          const {value} = declared;
          if (value._tag === "UnknownRun") {return yield* new UnknownRun({ runId: value.runId });}
          if (value._tag === "PlanRefused") {return yield* new PlanRefused({ errors: value.errors });}
          if (value._tag === "AnswerRefused") {return yield* new AnswerRefused({ reason: value.reason, runId: value.runId });}
          return yield* new ReplyRefused({ reason: value.reason, replyTo: value.replyTo });
        }
        return yield* httpRefused(name, status);
      }
      return body;
    });
  const call = (name: Exclude<Parameters<typeof answered>[0], "readRun">, input: unknown) =>
    Effect.gen(function* callRunGen() {
      const body = yield* answered(name, input);
      const report = decodeReport(body);
      if (Result.isFailure(report)) {return yield* failure(`called Mischief ${name}`, "the worker answered outside the RunReport schema", "check the worker and peons pins");}
      return report.success;
    });

  return {
    abort: (runId, supersededBy, reason) => call("abortRun", { reason, runId, supersededBy }).pipe(Effect.catchTags({ AnswerRefused: unexpected("abortRun"), PlanRefused: unexpected("abortRun"), ReplyRefused: unexpected("abortRun") })),
    answer: (runId, reply) => call("answerRun", { reply, runId }).pipe(Effect.catchTags({ PlanRefused: unexpected("answerRun"), ReplyRefused: unexpected("answerRun") })),
    deliver: (line) =>
      call("deliverReply", line).pipe(Effect.catchTags({ AnswerRefused: unexpected("deliverReply"), PlanRefused: unexpected("deliverReply"), UnknownRun: (unknown) => Effect.fail(new ReplyRefused({ reason: `run ${unknown.runId} is unknown`, replyTo: line.replyTo })) })),
    inspect: (runId) => call("inspectRun", { runId }).pipe(Effect.catchTags({ AnswerRefused: unexpected("inspectRun"), PlanRefused: unexpected("inspectRun"), ReplyRefused: unexpected("inspectRun") })),
    read: (runId) => answered("readRun", { runId }).pipe(
      Effect.catchTags({ AnswerRefused: unexpected("readRun"), PlanRefused: unexpected("readRun"), ReplyRefused: unexpected("readRun") }),
      Effect.flatMap((body) => {
        const record = decodeRecord(body);
        return Result.isSuccess(record) ? Effect.succeed(record.success) : Effect.fail(failure("called Mischief readRun", "the worker answered outside the RunRecord schema", "check the worker and peons pins"));
      }),
    ),
    submit: (runId, plan, docs) => call("submitPlan", { docs, plan, runId }).pipe(Effect.catchTags({ AnswerRefused: unexpected("submitPlan"), ReplyRefused: unexpected("submitPlan"), UnknownRun: unexpected("submitPlan") })),
  };
};

export const liveWatchHost = (options: LiveOptions): WatchHostPort => {
  const send = signedCapability(options);
  const call = <S extends Schema.ConstraintDecoder<unknown>>(name: string, input: unknown, schema: S) =>
    Effect.gen(function* callWatchGen() {
      const { body, ok, status } = yield* send(name, input);
      if (!ok) {
        const refused = Schema.decodeUnknownResult(WatchRefused)(body);
        return yield* Result.isSuccess(refused) ? Effect.fail(refused.success) : Effect.fail(httpRefused(name, status));
      }
      return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
        Effect.mapError(() => failure(`called Mischief ${name}`, "the worker answered outside the durable watch schema", "check the worker and peons pins, then retry with the same requestId if supplied")),
      );
    });
  return {
    arm: (input) => call("armWatch", input, ArmAck),
    cancel: (input) => call("cancelWatch", input, MutationAck),
    complete: (input) => call("completeWatch", input, MutationAck),
    inspect: (input) => call("inspectWatch", input, WatchStatus),
    list: (input) => call("listWatches", input, WatchList),
  };
};

// What the live host needs from the environment, refused as a 4-line prompt when it is missing.
export interface LiveEnv {
  readonly endpoint: string;
  readonly secretName: string;
  readonly audience: string;
}

// Fleet defaults, so a desk needs no env to run a peon:
// - the host comes from the machine's peons config (never committed: the address is private);
// - the identity follows Lockjaw's naming for a fleet agent, rat_king_fleet_agent_<project>.<row>_identity.
// An explicit env value always wins.
export interface FleetConfig {
  readonly mischiefHost?: string;
  readonly paused?: string;
  readonly researchTools?: "on" | "off";
}

export const identitySecretOf = (desk: string | undefined): string | undefined =>
  desk === undefined || desk === "" || desk === "off" ? undefined : `rat_king_fleet_agent_${desk.replaceAll("/", ".")}_identity`;

// The resolver checks listed callers first, including legacy pi- names. Only the
// current automatic form has exactly 20 lowercase hexadecimal characters.
const unnamedSession = (desk: string | undefined) =>
  desk === undefined || desk === "off" || /^pi-[0-9a-f]{20}$/u.test(desk);

const liveEnvWithoutPause = (env: Readonly<Record<string, string | undefined>>, tool: string, config: FleetConfig): LiveEnv | Prompt => {
  const envHost = env.MISCHIEF_HOST;
  const endpoint = envHost === undefined || envHost === "" ? config.mischiefHost : envHost;
  const desk = deskOf(env);
  const explicit = env.PEONS_IDENTITY_SECRET === "" ? undefined : env.PEONS_IDENTITY_SECRET;
  if (explicit === undefined && endpoint !== undefined && endpoint !== "" && unnamedSession(desk)) {return deskRequired();}
  const secretName = explicit ?? identitySecretOf(desk);
  const missing = [...(endpoint === undefined || endpoint === "" ? ["MISCHIEF_HOST"] : []), ...(secretName === undefined || secretName === "" ? ["PEONS_IDENTITY_SECRET"] : [])];
  const accepted = "MISCHIEF_HOST=<the Mischief worker origin, like http://host:port/> (or mischiefHost in ~/.config/peons/config.json) and PEONS_IDENTITY_SECRET=<the agent-secrets name of this desk's Rat King identity> (or RATKING_NAME, which names it by fleet convention)";
  if (missing.length > 0 || endpoint === undefined || secretName === undefined)
    {return prompt({ accepted, debug: DEBUG, did: `called ${tool}`, fix: `export ${missing.map((name) => `${name}=…`).join(" ")} in the desk's environment, /reload, then call ${tool} again`, tag: "HostUnset", why: `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set` });}
  if (Result.isFailure(Schema.decodeResult(Endpoint)(endpoint)))
    {return prompt({ accepted, debug: DEBUG, did: `called ${tool}`, fix: `set MISCHIEF_HOST to the worker origin ending in /, /reload, then call ${tool} again`, tag: "HostUnset", why: "MISCHIEF_HOST is not an origin without credentials, path, query or fragment" });}
  return { audience: env.MISCHIEF_AUDIENCE ?? DEFAULT_AUDIENCE, endpoint, secretName };
};

export const liveEnv = (env: Readonly<Record<string, string | undefined>>, tool: string, config: FleetConfig = {}): LiveEnv | Prompt => {
  const usesConfigHost = env.MISCHIEF_HOST === undefined || env.MISCHIEF_HOST === "";
  const pause = config.paused?.replaceAll(/\s+/gu, " ").trim();
  if (usesConfigHost && pause !== undefined && pause !== "") {
    const reason = pause.length <= 200 ? pause : `${pause.slice(0, 199)}…`;
    return prompt({ accepted: "a Mischief worker that is available", debug: DEBUG, did: `called ${tool}`, fix: "repeat the same call later", tag: "MischiefPaused", why: `this is a planned pause: ${reason}. Nothing was started or changed by this call. Runs already started keep going; repeat the same call later` });
  }
  return liveEnvWithoutPause(env, tool, config);
};

// Cache the connection and its signer together, not the selection. A resolved
// worker change must never send the new worker's grants to the previous one.
export const makeLiveConnection = ({ fetch, signerFor, success }: { readonly success?: () => void; readonly fetch: LiveOptions["fetch"]; readonly signerFor: (name: string) => LiveOptions["signer"] }) => {
  // Runs, watches and boxes share this transport, even when one tool makes several requests.
  const observedFetch: typeof fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (response.ok) {success?.();}
    return response;
  };
  let latest: { readonly env: LiveEnv; readonly options: LiveOptions; readonly host: RunHostPort } | undefined;
  return ({ env, tool, config }: { readonly env: Readonly<Record<string, string | undefined>>; readonly tool: string; readonly config: FleetConfig }) => {
    const resolved = liveEnv(env, tool, config);
    if (resolved instanceof Prompt) {return resolved;}
    const { audience, endpoint, secretName } = resolved;
    if (latest?.env.endpoint === endpoint && latest.env.secretName === secretName && latest.env.audience === audience) {return latest;}
    const options = { audience, endpoint, fetch: observedFetch, signer: signerFor(secretName) };
    latest = { env: resolved, host: liveRunHost(options), options };
    return latest;
  };
};

const leaseRefused = (why: string) =>
  prompt({ accepted: "an agent-secrets name whose value is this desk's Rat King identity JSON", debug: DEBUG, did: "leased the desk identity for a Mischief call", fix: "check PEONS_IDENTITY_SECRET with secrets_status, /reload, then retry the call", tag: "IdentityUnavailable", why });

export const leaseWithSecretsCli = (name: string): Effect.Effect<string, Prompt> =>
  Effect.callback<string, Prompt>((resume) => {
    execFile("secrets", ["lease", name, "--ttl", "15m", "--client-id", "peons-pi"], { maxBuffer: 64 * 1024, timeout: 15_000 }, (failed, stdout) => {
      resume(failed === null && stdout.length > 0 ? Effect.succeed(stdout) : Effect.fail(leaseRefused("agent-secrets did not lease it")));
    });
  });

// Leases, decodes and imports the identity once, then reuses it for ten minutes.
export const leasedSigner = (name: string, lease: (name: string) => Effect.Effect<string, Prompt> = leaseWithSecretsCli, clock: () => number = Date.now): Effect.Effect<Signer, Prompt> => {
  let held: { readonly signer: Signer; readonly until: number } | null = null;
  return Effect.gen(function* leasedSignerGen() {
    if (held !== null && held.until > clock()) {return held.signer;}
    const text = yield* lease(name);
    const identity = Schema.decodeResult(Schema.fromJsonString(Identity))(text.trim());
    if (Result.isFailure(identity)) {return yield* leaseRefused("the leased value is not a Rat King identity");}
    const key = yield* Effect.tryPromise({
      catch: () => leaseRefused("the identity has no usable ES256 signing key"),
      try: async () => await crypto.subtle.importKey("jwk", identity.success.signing, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]),
    });
    const signer = { did: identity.success.did, key };
    held = { signer, until: clock() + 10 * 60_000 };
    return signer;
  });
};
