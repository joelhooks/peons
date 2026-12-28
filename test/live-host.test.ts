import { Effect, Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { leasedSigner, liveEnv, liveRunHost, liveWatchHost, makeLiveConnection } from "../extensions/pi/live-host.ts";
import { makeReporter, observersFor, reportingHost } from "../extensions/pi/fleet-issue.ts";
import { mischiefRunId, Prompt } from "../src/compile.ts";
import { CatalogEntry } from "../src/contract.ts";
import { RoutingTable } from "../src/routing.ts";
import { ThinkTemplate } from "../src/think-template.ts";
import { loadCatalog } from "../extensions/pi/catalog.ts";
import { DESK, ROOT, bodyText, catalog, fakeHost, jsonResponse, toolsWith, urlText } from "./support.ts";

const P256_HALF = 0xff_ff_ff_ff_00_00_00_00_ff_ff_ff_ff_ff_ff_ff_ff_bc_e6_fa_ad_a7_17_9e_84_f3_b9_ca_c2_fc_63_25_51n / 2n;
const fromB64 = (text: string) => Buffer.from(text, "base64url");

const jwk = async (key: CryptoKey) => {
  const { crv, d, kty, x, y } = await crypto.subtle.exportKey("jwk", key);
  return { crv, d, kty, x, y };
};

const identity = async () => {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const agreement = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return { publicKey: signing.publicKey, text: JSON.stringify({ agreement: await jwk(agreement.privateKey), did: "did:web:agent-graph.desk.pi.ratking-fleet.invalid", signing: await jwk(signing.privateKey) }) };
};

const report = { docs: {}, planId: "peon-x", planVersion: 1, runId: "run-abc", status: "running", transitions: 0, value: "work" };

// Only the selected job goes through HTTP; the other submissions use the in-memory host.
const failingJob = async (respond: typeof fetch) => {
  const { text } = await identity();
  const denied = liveRunHost({ audience: "aud", endpoint: "http://m.example/", fetch: respond, signer: leasedSigner("fixture", () => Effect.succeed(text)) });
  const fake = fakeHost();
  const id = mischiefRunId(DESK, "batch-2");
  let failing = true;
  const tools = toolsWith({ ...fake.host, submit: (key, plan, docs) => (failing && key === id ? denied : fake.host).submit(key, plan, docs) });
  const swarm = async () => await Effect.runPromise(tools.peon_swarm({ briefs: Array.from({ length: 16 }, (_, index) => `private brief ${index}`), swarmId: "batch", workType: "scan" }));
  return { fake, recover: () => {failing = false;}, swarm, tools };
};

const inspectFailure = async (response: Response) => {
  const { text } = await identity();
  const host = liveRunHost({ audience: "aud", endpoint: "http://m.example/", fetch: async () => await Promise.resolve(response), signer: leasedSigner("fixture", () => Effect.succeed(text)) });
  const out = await Effect.runPromise(toolsWith(host).peon_run({ brief: "Find callers.", workType: "scan" }));
  expect(out).toMatchObject({ data: { tag: "HostFailure" }, isError: true });
  return out.text;
};

describe("live run host", () => {
  it.each(["pi-01234567-89ab-7cde-8abc-01234", "pi-01234567"])("allows a listed legacy name %s", (name) => {
    expect(liveEnv({ MISCHIEF_HOST: "http://m.example/", RATKING_NAME: name }, "peon_status")).toMatchObject({ secretName: `rat_king_fleet_agent_${name}_identity` });
  });

  it("refuses automatic session names before leasing and translates the matching 401 without filing", async () => {
    const config = { mischiefHost: "http://m.example/" };
    const env = { RATKING_NAME: "pi-0123456789abcdef0123" };
    const { text } = await identity();
    const names: string[] = [];
    const connect = makeLiveConnection({
      fetch: async () => await jsonResponse({ code: "FleetAdmissionRefused", error: "fleet admission requires a project and row in the Rat King Pi DID template. Use a registered fleet identity and retry with a fresh signed request." }, 401),
      signerFor: (name) => {names.push(name); return leasedSigner(name, () => Effect.succeed(text));},
    });
    const refusal = connect({ config, env, tool: "peon_swarm" });
    if (!(refusal instanceof Prompt)) {throw new Error("automatic name reached signer");}
    expect(refusal.message).toMatch(/no desk name \(project\/row\).*nothing was started/iu);
    expect(refusal.fix).toMatch(/ask a desk.*Muster/u);
    expect(connect({ config, env, tool: "watch_list" })).toBeInstanceOf(Prompt);
    expect(connect({ config, env: {}, tool: "watch_list" })).toEqual(refusal);
    expect(connect({ config, env: { ...env, PEONS_DESK: "" }, tool: "peon_status" })).toEqual(refusal);
    expect(names).toEqual([]);
    for (const name of ["switchboard", "example-owner", "pi-tools/desk"]) {
      expect(connect({ config, env: { ...env, PEONS_DESK: name }, tool: "peon_run" })).not.toBeInstanceOf(Prompt);
    }
    const explicit = connect({ config, env: { ...env, PEONS_IDENTITY_SECRET: "fixture" }, tool: "peon_run" });
    if (explicit instanceof Prompt) {throw explicit;}
    expect(names.at(-1)).toBe("fixture");
    const filed: string[] = [];
    const reporter = makeReporter({ env: {}, exec: async (bin) => {filed.push(bin); return await Promise.resolve({ code: 0, out: "" });} });
    const tools = toolsWith(reportingHost(explicit.host, observersFor(reporter, "peon_swarm")));
    const out = await Effect.runPromise(tools.peon_swarm({ briefs: ["check"], workType: "scan" }));
    expect(out.text).toBe(refusal.message);
    await reporter.settled();
    expect(filed).toEqual([]);
  });

  it("waits 15 minutes across admission codes and capabilities, resets on success or session start, and files ordinary 503s immediately", async () => {
    let now = 0;
    const calls: string[] = [];
    const reporter = makeReporter({ clock: () => now, env: {}, exec: async (_, args) => {
      if (args[0] === "report") {calls.push(args.join(" "));}
      return await Promise.resolve({ code: 0, out: "" });
    } });
    const { text } = await identity();
    const directory = "FleetDirectoryUnconfirmed";
    const unavailable = "FleetAdmissionUnavailable";
    let code = directory;
    const connect = makeLiveConnection({
      fetch: async () => code === "ok" ? await jsonResponse(report) : await jsonResponse({ code }, 503),
      signerFor: () => leasedSigner("fixture", () => Effect.succeed(text)),
      success: reporter.success,
    });
    const connection = connect({ config: { mischiefHost: "http://m.example/" }, env: { RATKING_NAME: DESK }, tool: "peon_status" });
    if (connection instanceof Prompt) {throw connection;}
    const call = async (time: number, response: string, read = false) => {
      now = time;
      code = response;
      const host = reportingHost(connection.host, observersFor(reporter, read ? "peon_read" : "peon_status"));
      await (read ? Effect.runPromiseExit(host.read("x")) : Effect.runPromiseExit(host.inspect("x")));
      await reporter.settled();
    };
    await call(0, directory);
    await call(900_000, "ok");
    await call(910_000, unavailable);
    expect(calls).toEqual([]);
    reporter.reset();
    await call(2_000_000, directory);
    await call(500_000, unavailable);
    await call(2_899_999, directory);
    expect(calls).toEqual([]);
    await call(2_900_000, unavailable, true);
    await call(3_000_000, directory);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(new Date(2_000_000).toISOString());
    await call(3_100_000, "Busy");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("HTTP 503): Busy");
  });
  it("refuses planned pauses before signing or fetching, for runs and watches", () => {
    const reason = `${"planned maintenance ".repeat(20)}unique-pause-tail`;
    let signed = 0;
    let fetched = 0;
    const connect = makeLiveConnection({
      fetch: async () => { fetched += 1; return await Promise.resolve(jsonResponse(report)); },
      signerFor: () => { signed += 1; return Effect.die("signer should not be called"); },
    });
    const config = { mischiefHost: "http://m.example/", paused: reason };
    const run = connect({ config, env: { PEONS_DESK: "agent-graph/desk" }, tool: "peon_run" });
    const watch = connect({ config, env: { PEONS_DESK: "agent-graph/desk" }, tool: "watch_arm" });
    expect(run).toBeInstanceOf(Prompt);
    expect(watch).toBeInstanceOf(Prompt);
    for (const refusal of [run, watch]) {
      expect(refusal instanceof Prompt && refusal.message).toContain("MischiefPaused");
      expect(refusal instanceof Prompt && refusal.message).toContain("planned maintenance");
      expect(refusal instanceof Prompt && refusal.message).toContain("Nothing was started or changed by this call");
      expect(refusal instanceof Prompt && refusal.message).toContain("Runs already started keep going");
      expect(refusal instanceof Prompt && refusal.message).toContain("repeat the same call later");
      const pauseLine = refusal instanceof Prompt ? refusal.message.split("\n")[0] ?? "" : "";
      expect(pauseLine).toContain("planned maintenance ".repeat(10).trim());
      expect(pauseLine).not.toContain("unique-pause-tail");
      expect(pauseLine).toContain("…");
    }
    expect(signed).toBe(0);
    expect(fetched).toBe(0);
  });

  it("ignores empty pauses, lets MISCHIEF_HOST win, and resumes when lifted", async () => {
    const { text } = await identity();
    const seen: string[] = [];
    const connect = makeLiveConnection({
      fetch: async (url) => { seen.push(urlText(url)); return await jsonResponse(report); },
      signerFor: () => leasedSigner("fixture", () => Effect.succeed(text)),
    });
    const env = { PEONS_DESK: "agent-graph/desk" };
    expect(connect({ config: { mischiefHost: "http://m.example/", paused: "  " }, env, tool: "peon_run" })).not.toBeInstanceOf(Prompt);
    expect(connect({ config: { mischiefHost: "http://m.example/", paused: "maintenance" }, env: { ...env, MISCHIEF_HOST: "http://env.example/" }, tool: "peon_run" })).not.toBeInstanceOf(Prompt);
    let config: { mischiefHost: string; paused?: string } = { mischiefHost: "http://m.example/", paused: "maintenance" };
    expect(connect({ config, env, tool: "peon_run" })).toBeInstanceOf(Prompt);
    config = { mischiefHost: "http://m.example/" };
    const resumed = connect({ config, env, tool: "peon_run" });
    expect(resumed).not.toBeInstanceOf(Prompt);
    if (!(resumed instanceof Prompt)) {await Effect.runPromise(resumed.host.inspect("run-abc"));}
    expect(seen).toEqual(["http://m.example/inspectRun"]);
  });

  it("routes the next call to the changed config origin without restarting, and keys the signer and audience", async () => {
    const { text } = await identity();
    const seen: string[] = [];
    const signerNames: string[] = [];
    const connect = makeLiveConnection({
      fetch: async (url) => {
        seen.push(urlText(url));
        return await jsonResponse(report);
      },
      signerFor: (name) => {
        signerNames.push(name);
        return leasedSigner(name, () => Effect.succeed(text));
      },
    });
    let config = { mischiefHost: new URL("https://first.example/").href, researchTools: "off" } as const satisfies Parameters<typeof connect>[0]["config"];
    const env = { MISCHIEF_AUDIENCE: "first-audience", PEONS_DESK: "agent-graph/desk" };
    const current = () => {
      const connection = connect({ config, env, tool: "peon_status" });
      if (connection instanceof Prompt) {throw connection;}
      return connection;
    };
    const first = current();
    await Effect.runPromise(first.host.inspect("run-abc"));
    expect(current()).toBe(first);
    config = { ...config, mischiefHost: new URL("https://second.example/").href };
    const second = current();
    await Effect.runPromise(second.host.inspect("run-abc"));
    expect(second.host).not.toBe(first.host);
    expect(seen).toEqual(["https://first.example/inspectRun", "https://second.example/inspectRun"]);
    env.PEONS_DESK = "agent-graph/reader";
    const third = current();
    expect(third.options.signer).not.toBe(second.options.signer);
    env.MISCHIEF_AUDIENCE = "next-audience";
    expect(current().options.audience).toBe("next-audience");
    expect(signerNames).toEqual([
      "rat_king_fleet_agent_agent-graph.desk_identity", "rat_king_fleet_agent_agent-graph.desk_identity",
      "rat_king_fleet_agent_agent-graph.reader_identity", "rat_king_fleet_agent_agent-graph.reader_identity",
    ]);
  });

  it("signs each capability call as the desk's DID with a verifiable low-S ES256 service token", async () => {
    const { text, publicKey } = await identity();
    let leases = 0;
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const host = liveRunHost({
      audience: "did:web:mischief.worker.pi.ratking-fleet.invalid#mischief",
      endpoint: "http://mischief.example:28000/",
      fetch: async (url, init) => {
        seen.push({ init, url: urlText(url) });
        return await jsonResponse(report);
      },
      now: () => 1000,
      signer: leasedSigner("rat_king_desk_identity", () => Effect.sync(() => {
        leases += 1;
        return text;
      })),
    });
    expect(await Effect.runPromise(host.inspect("run-abc"))).toMatchObject({ runId: "run-abc", status: "running" });
    await Effect.runPromise(host.deliver({ body: "yes", replyTo: "run-abc/work#1", runId: "run-abc" }));
    await Effect.runPromise(host.answer("run-abc", "pass"));
    await Effect.runPromise(host.abort("run-abc", "replacement-a2", "superseded"));
    expect(leases).toBe(1);
    expect(seen.map(({ url }) => url)).toEqual(["http://mischief.example:28000/inspectRun", "http://mischief.example:28000/deliverReply", "http://mischief.example:28000/answerRun", "http://mischief.example:28000/abortRun"]);
    expect(JSON.parse(bodyText(seen[2]?.init))).toEqual({ reply: "pass", runId: "run-abc" });
    expect(JSON.parse(bodyText(seen[3]?.init))).toEqual({ reason: "superseded", runId: "run-abc", supersededBy: "replacement-a2" });
    const abortToken = new Headers(seen[3]?.init?.headers).get("authorization")?.split(".")[1] ?? "";
    expect(JSON.parse(fromB64(abortToken).toString())).toMatchObject({ lxm: "sh.mschf.mischief.abortRun" });
    expect(seen[3]?.init?.method).toBe("POST");
    const headers = new Headers(seen[0]?.init?.headers);
    const [header, payload, signature] = (headers.get("authorization") ?? "").replace(/^Bearer /u, "").split(".");
    expect(JSON.parse(fromB64(header ?? "").toString())).toEqual({ alg: "ES256", kid: "#atproto", typ: "JWT" });
    expect(JSON.parse(fromB64(payload ?? "").toString())).toMatchObject({ aud: "did:web:mischief.worker.pi.ratking-fleet.invalid#mischief", exp: 1060, iat: 1000, iss: "did:web:agent-graph.desk.pi.ratking-fleet.invalid", lxm: "sh.mschf.mischief.inspectRun" });
    const bytes = fromB64(signature ?? "");
    expect(BigInt(`0x${bytes.subarray(32).toString("hex")}`) <= P256_HALF).toBe(true);
    expect(await crypto.subtle.verify({ hash: "SHA-256", name: "ECDSA" }, publicKey, bytes, new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.redirect).toBe("error");
  });

  it("maps a declared UnknownRun failure, and refuses a non-identity lease without echoing it", async () => {
    const { text } = await identity();
    const host = liveRunHost({ audience: "aud", endpoint: "http://m.example/", fetch: async () => await jsonResponse({ _tag: "UnknownRun", runId: "run-x" }, 422), signer: leasedSigner("n", () => Effect.succeed(text)) });
    const exit = await Effect.runPromiseExit(host.inspect("run-x"));
    const abortUnknown = await Effect.runPromiseExit(host.abort("run-x", undefined, "cap"));
    expect(Exit.isFailure(abortUnknown) && JSON.stringify(abortUnknown.cause)).toContain("UnknownRun");
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("UnknownRun");
    const declared = (body: unknown) => liveRunHost({ audience: "aud", endpoint: "http://m.example/", fetch: async () => await jsonResponse(body, 422), signer: leasedSigner("n", () => Effect.succeed(text)) });
    const refused = await Effect.runPromiseExit(declared({ _tag: "PlanRefused", errors: ["peon: needs on.done"] }).submit("run-x", { defaults: { agent: {} }, envelope: { maxAgents: 1, maxDepth: 1, maxSteps: 2, maxThinking: "low", models: ["sol"], names: [], thresholds: { judge: 0.8 } }, id: "run-x", machine: { id: "run-x", initial: "done", states: { done: { type: "final" } } } }, {}));
    expect(Exit.isFailure(refused) && JSON.stringify(refused.cause)).toContain("needs on.done");
    const answer = await Effect.runPromiseExit(declared({ _tag: "AnswerRefused", reason: "not an option", runId: "run-x" }).answer("run-x", "maybe"));
    expect(Exit.isFailure(answer) && JSON.stringify(answer.cause)).toContain("AnswerRefused");
    const bad = await Effect.runPromiseExit(leasedSigner("n", () => Effect.succeed("not-an-identity-SECRETVALUE")));
    expect(Exit.isFailure(bad)).toBe(true);
    expect(Exit.isFailure(bad) && JSON.stringify(bad.cause)).not.toContain("SECRETVALUE");
  });

  it.each(["FleetDirectoryUnconfirmed", "FleetAdmissionUnavailable"])("explains %s before dispatch and honors Retry-After", async (code) => {
    const message = await inspectFailure(Response.json({ code, error: "private details" }, { headers: { "Retry-After": "210" }, status: 503 }));
    expect(message).toContain("Rat King");
    expect(message).toContain("Nothing was started or changed by this call");
    expect(message).toContain("210 seconds");
    expect(message).toContain("same run or swarm ID");
    expect(message).not.toContain("private details");
  });

  it("never retries a submit or prints free text when admission is unavailable", async () => {
    let attempts = 0;
    const { tools } = await failingJob(async () => {
      attempts += 1;
      return await jsonResponse({ code: "FleetDirectoryUnconfirmed", error: "private details" }, 503);
    });
    const out = await Effect.runPromise(tools.peon_run({ brief: "check", runId: "batch-2", workType: "scan" }));
    expect(out.text).toContain("a few minutes");
    expect(out.text).toContain("Nothing was started");
    expect(out.text).not.toContain("private details");
    expect(attempts).toBe(1);
  });

  it("honors an uncoded delay without claiming admission and keeps submit reasons private", async () => {
    const message = await inspectFailure(new Response(null, { headers: { "Retry-After": "30" }, status: 503 }));
    expect(message).toContain("the worker failed (HTTP 503)");
    expect(message).toMatch(/30 seconds.*safe to repeat.*same run or swarm ID/u);
    expect(message).not.toContain("Nothing was started");
    const { tools } = await failingJob(async () => await jsonResponse({ code: "Busy", error: "private evidence" }, 500));
    const out = await Effect.runPromise(tools.peon_run({ brief: "check", runId: "batch-2", workType: "scan" }));
    expect(out.text).toContain("HTTP 500): Busy");
    expect(out.text).not.toContain("private evidence");
  });

  it("keeps watch retry guidance tied to the request ID, even without a code", async () => {
    const { text } = await identity();
    const host = liveWatchHost({ audience: "aud", endpoint: "http://m.example/", fetch: async () => await Promise.resolve(Response.json({ error: "Directory unavailable" }, { headers: { "Retry-After": "12" }, status: 503 })), signer: leasedSigner("fixture", () => Effect.succeed(text)) });
    const out = await Effect.runPromise(Effect.result(host.cancel({ requestId: "cancel", watchId: "watch" })));
    expect(out._tag).toBe("Failure");
    expect(JSON.stringify(out)).toMatch(/12 seconds.*same requestId/u);
    expect(JSON.stringify(out)).not.toContain("Nothing was started");
  });

  it.each(["-1", "2.5", "0", "1e2", "9999999999"])("ignores invalid delay %s and does not infer admission from prose", async (delay) => {
    const message = await inspectFailure(Response.json({ code: "Busy", error: "Directory unavailable" }, { headers: { "Retry-After": delay }, status: 503 }));
    expect(message).toContain("the worker failed (HTTP 503): Busy: Directory unavailable");
    expect(message).not.toMatch(/seconds|Nothing was started/u);
  });

  it("withholds credentials in a 500 reason and never treats it as admission", async () => {
    const secret = "x".repeat(40);
    const message = await inspectFailure(Response.json({ code: "FleetDirectoryUnconfirmed", reason: `rejected ${secret}` }, { status: 500 }));
    expect(message).toContain("HTTP 500): FleetDirectoryUnconfirmed: [refusal details withheld: possible credential]");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("Nothing was started");
  });

  it("keeps the old failure for absent, unreadable, oversized or non-JSON bodies", async () => {
    const bodies = [null, "<html>offline", JSON.stringify({ code: "FleetDirectoryUnconfirmed", error: " ".repeat(100_000) }), new ReadableStream<Uint8Array>({ start(controller) {controller.error(new Error("broken"));} })];
    const messages = await Promise.all(bodies.map(async (body) => await inspectFailure(new Response(body, { status: 503 }))));
    for (const message of messages) {
      expect(message).toContain("the worker failed (HTTP 503)\n");
      expect(message).toContain("Fix: check Mischief worker health and retry the same call");
    }
  });

  const registrationHint = "make sure your Rat King name is registered (ratking status), then ask peons/desk";
  const authHint = "ask peons/desk to check why Mischief could not authenticate this request";
  const grantHint = "ask peons/desk to check this caller's capability grant";
  it.each([
    { body: { _tag: "NotGranted", message: "This caller cannot inspect runs." }, detail: ": NotGranted: This caller cannot inspect runs.", hint: grantHint, status: 401 },
    { body: { _tag: "NotGranted", code: 17, message: "No inspectRun grant.", reason: true }, detail: ": NotGranted: 17: No inspectRun grant.", hint: grantHint, status: 401 },
    { body: { _tag: "NotGranted", code: [17], message: "No inspectRun grant." }, detail: ": NotGranted: No inspectRun grant.", hint: grantHint, status: 401 },
    { body: null, detail: "", hint: "ask peons/desk to check why Mischief could not authenticate this request", status: 401 },
    { body: { code: "NotRegistered", error: "No matching directory entry." }, detail: ": NotRegistered: No matching directory entry.", hint: registrationHint, status: 401 },
    { body: { error: "FleetCredentialScanLimit", message: "Limit" }, detail: ": FleetCredentialScanLimit: Limit", hint: authHint, status: 403 },
    { body: { _tag: "Directory.Miss", code: "Caller.NotFound" }, detail: ": Directory.Miss: Caller.NotFound", hint: authHint, status: 403 },
    { body: { _tag: "NotGranted", message: "fleet.directory.lookup" }, detail: ": NotGranted: fleet.directory.lookup", hint: grantHint, status: 403 },
    { body: { _tag: "FleetDirectoryUnconfirmed", message: "FleetKeyRefreshCoolingDown" }, detail: ": FleetDirectoryUnconfirmed: [refusal details withheld: possible credential]", hint: authHint, status: 403 },
    { body: { error: "NotGranted", message: "No inspectRun grant." }, detail: ": NotGranted: No inspectRun grant.", hint: grantHint, status: 403 },
    { body: { _tag: "UnknownRun", message: "That run is not visible.", runId: "run-x" }, detail: ": UnknownRun: That run is not visible.", hint: "that run ID isn't yours, or doesn't exist", status: 401 },
    { body: { _tag: "NotGranted", message: "word ".repeat(64) }, detail: `: NotGranted: ${"word ".repeat(64).slice(0, 287)}…`, hint: grantHint, status: 403 },
  ])("shows Mischief's HTTP $status refusal: $detail", async ({ body, detail, hint, status }) => {
    const { text } = await identity();
    const signer = leasedSigner("fixture", () => Effect.succeed(text));
    const host = liveRunHost({ audience: "aud", endpoint: "http://m.example/", fetch: async () => body === null ? new Response(null, { status }) : await jsonResponse(body, status), signer });
    const out = await Effect.runPromise(toolsWith(host).peon_run({ brief: "Find callers.", workType: "scan" }));
    expect(out).toMatchObject({ data: { tag: "HostFailure" }, isError: true });
    expect(out.text.split("\n")).toEqual([
      `HostFailure: you called Mischief inspectRun, and it failed because the worker refused the call (HTTP ${status})${detail}`,
      "Accepted: a Mischief worker that answers its capability schema",
      `Fix: ${hint}`,
      "Debug: read extensions/pi/live-host.ts in joelhooks/peons",
    ]);
  });

  it.each([
    { credential: [JSON.stringify({ alg: "HS256" }), JSON.stringify({ sub: "fixture" }), "signature"].map((part) => Buffer.from(part).toString("base64url")).join("."), kind: "reflected JWT" },
    { credential: Buffer.alloc(20, 0xab).toString("hex"), kind: "opaque 40-hex token" },
    { credential: Buffer.alloc(18, 0xff).toString("base64url"), kind: "opaque base64url" },
    { credential: Buffer.alloc(18, 0xff).toString("base64"), kind: "opaque base64" },
    { credential: null, kind: "signed request token" },
  ])("withholds a $kind before truncation, but keeps the tag and code", async ({ credential }) => {
    const { text } = await identity();
    const signer = leasedSigner("fixture", () => Effect.succeed(text));
    let reflected = "";
    const host = liveRunHost({ audience: "aud", endpoint: "http://m.example/", fetch: async (_url, init) => {
      reflected = credential ?? new Headers(init?.headers).get("authorization")?.replace(/^Bearer /u, "") ?? "";
      const message = `${"word ".repeat(57)}rejected ${reflected}`;
      return await jsonResponse({ _tag: "NotGranted", code: 4037, message }, 403);
    }, signer });
    const out = await Effect.runPromise(toolsWith(host).peon_run({ brief: "Find callers.", workType: "scan" }));
    expect(reflected).not.toBe("");
    expect(out.text).toContain("NotGranted: 4037: [refusal details withheld: possible credential]");
    expect(out.text).not.toContain(reflected.slice(0, 6));
  });

  const markers = "This submission could not be checked for credentials because it has private-key BEGIN or END markers near text that could be a key, or has too many markers to check. If it holds a key, pass the key's secret-store name instead. If it only mentions markers, write them without their dashes and retry.";
  const limit = "This submission could not be checked for credentials. Send a smaller JSON object and retry.";
  const acceptedBody = "a JSON submission small enough to check, with secret-store names instead of credentials";
  const split = "split the evidence into smaller requests and retry";
  const credential = "this brief carries a credential; pass its secret-store name instead";
  const oldTooLarge = "Directory requests may carry at most 12345 bytes. Send a smaller JSON body and retry.";
  const tooLarge = "Requests may carry at most 1048576 bytes. This one is larger, so nothing was stored or run. Send only the parts of each doc the steps need, or split the work into several runs, then retry.";
  const lessText = "send only the parts of each doc the steps need, or split the work into several runs, then retry";
  it.each([
    [403, "FleetCredentialScanLimit", "key markers", markers, markers,
      "a JSON submission with secret-store names instead of keys and private-key markers written without dashes",
      "if the submission holds a key, pass its secret-store name instead; if it only mentions markers, write them without their dashes and retry"],
    [403, "FleetCredentialScanLimit", "old limit", limit, limit, acceptedBody, split],
    [403, "FleetCredentialScanLimit", "missing message", undefined, limit, acceptedBody, split],
    [403, "FleetCredentialScanLimit", "unknown message", `${markers} private evidence`, limit, acceptedBody, split],
    [403, "FleetSubmissionRefused", "credential", credential, credential, acceptedBody, "replace the credential with its secret-store name and retry"],
    [413, "FleetBodyTooLarge", "body size", tooLarge, tooLarge, acceptedBody, lessText],
    [413, "FleetBodyTooLarge", "old body size", oldTooLarge, oldTooLarge, acceptedBody, lessText],
    [413, "FleetBodyTooLarge", "unknown body size", `${tooLarge} private evidence`, "the submission exceeds the request size limit", acceptedBody, lessText],
  ] as const)("isolates a %s %s on both tools: %s", async (status, error, _name, message, why, accepted, fix) => {
    const { fake, swarm, tools } = await failingJob(async () => await jsonResponse({ error, message }, status));
    const single = await Effect.runPromise(tools.peon_run({ brief: "private brief", runId: "batch-2", workType: "scan" }));
    expect(single.isError).toBe(true);
    expect(single.text).toContain(why);
    expect(single.text).not.toContain("grant");
    expect(single.text.split("\n").slice(1, 3)).toEqual([`Accepted: ${accepted}`, `Fix: ${fix}`]);
    const out = await swarm();
    expect(out.isError, out.text).toBe(false);
    const { results } = Schema.decodeUnknownSync(Schema.Struct({ results: Schema.Array(Schema.Unknown) }))(out.data);
    expect(results[2]).toMatchObject({ accepted, fix, runId: "batch-2", tag: error, type: "peon.refused" });
    expect(out.text).toContain(why);
    expect(JSON.stringify([single, out])).not.toContain("private evidence");
    expect(out.text).not.toContain("private brief");
    expect(fake.calls.submit).toHaveLength(15);
  });

  it("isolates a desk-only 403 without retrying a plan with no research grants or reflecting prose", async () => {
    let attempts = 0;
    const { swarm } = await failingJob(async () => {
      attempts += 1;
      return await jsonResponse({ error: "SandboxTemplatesDeskOnly", message: "private evidence" }, 403);
    });
    const out = await swarm();
    expect(out.isError).toBe(false);
    expect(out.text).toContain("SandboxTemplatesDeskOnly");
    expect(JSON.stringify(out)).not.toContain("private evidence");
    expect(attempts).toBe(1);
  });

  it("never reflects an unexpected scanner message into a refusal", async () => {
    const { tools } = await failingJob(async () => await jsonResponse({ error: "FleetSubmissionRefused", message: "private brief 2 and private evidence" }, 403));
    const out = await Effect.runPromise(tools.peon_run({ brief: "private brief 2", docs: { patch: "private evidence" }, runId: "batch-2", workType: "scan" }));
    expect(out.text).toContain("FleetSubmissionRefused");
    expect(JSON.stringify(out)).not.toContain("private");
  });

  it.each([
    [401, "SandboxTemplatesDeskOnly", "SandboxTemplatesDeskOnly"],
    [403, "NotGranted", "capability grant"],
    [401, "AuthRequired", "authenticate"],
    [403, "Unrecognized", "authenticate"],
    [500, "FleetSubmissionRefused", "HTTP 500"],
    [0, "offline", "connection"],
  ] as const)("stops on %s %s, counts confirmed submissions and resumes", async (status, error, hint) => {
    const { fake, recover, swarm } = await failingJob(async () => {
      if (status === 0) {throw new Error("offline");}
      return await jsonResponse({ error, message: "private brief 2" }, status);
    });
    const out = await swarm();
    expect(out.isError).toBe(true);
    expect(out.text).toContain(hint);
    expect(out.text.split("\n")).toHaveLength(4);
    expect(out.text).toContain("job 2 (batch-2)");
    expect(out.text).toContain(`${fake.calls.submit.length} of 16`);
    expect(out.text).toMatch(/same call.*without starting.*twice/u);
    expect(out.text).not.toContain("private brief");
    expect(fake.calls.submit.length).toBeLessThan(15);
    recover();
    const resumed = await swarm();
    expect(resumed.isError).toBe(false);
    expect(fake.calls.submit).toHaveLength(16);
    expect(new Set(fake.calls.submit).size).toBe(16);
  });

  it("refuses with a 4-line prompt when MISCHIEF_HOST or PEONS_IDENTITY_SECRET is missing or malformed", () => {
    for (const env of [{}, { PEONS_IDENTITY_SECRET: "n" }, { MISCHIEF_HOST: "http://user:pw@m.example/path", PEONS_IDENTITY_SECRET: "n" }]) {
      const out = liveEnv(env, "peon_run");
      expect(out).toBeInstanceOf(Prompt);
      expect(out instanceof Prompt && out.message.split("\n").map((line) => line.split(":")[0])).toEqual(["HostUnset", "Accepted", "Fix", "Debug"]);
    }
    expect(liveEnv({ MISCHIEF_HOST: "http://m.example/", PEONS_IDENTITY_SECRET: "n" }, "peon_run")).toEqual({ audience: "did:web:mischief.worker.pi.ratking-fleet.invalid#mischief", endpoint: "http://m.example/", secretName: "n" });
  });
});

describe("catalog", () => {
  it("seam: the live routing.json, catalog.json and templates load and decode", async () => {
    const live = await Effect.runPromise(loadCatalog(ROOT));
    expect(Schema.is(RoutingTable)(live.routing)).toBe(true);
    expect(live.entries.every(Schema.is(CatalogEntry))).toBe(true);
    expect(live.think.every((loaded) => Schema.is(ThinkTemplate)(loaded.spec))).toBe(true);
  });

  it("peon_catalog lists catalog entries as runnable or not, tool peons apart, and the routes", async () => {
    const out = await Effect.runPromise(toolsWith(fakeHost().host).peon_catalog({}));
    expect(out.text.split("\n").slice(0, 5)).toEqual([
      "🪓 3 catalog peons (2 runnable), 4 routes (table v3); outcome rates are unmeasured until outcome events land.",
      `- fix-review@1 · judge · sol high · runnable, digest ${catalog.think[0]?.digest.slice(0, 12)}`,
      `- fix-ask@2 · read · gpt-6-luna medium · runnable, digest ${catalog.think[1]?.digest.slice(0, 12)}`,
      "- fix-build@1 · work · sol high · not cell-ready",
      `- fix-tool@1 · tool peon, not in catalog.json · openai-codex/gpt-6.1-sol medium · digest ${"0".repeat(12)} · not run by peon_run`,
    ]);
  });
});
