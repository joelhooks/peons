import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect, Schema } from "effect";

import { executeBox } from "../extensions/pi/box.ts";
import { bodyText, jsonResponse, urlText } from "./support.ts";

export const jobId = "clock";
export const repo = "joelhooks/peons";
export const bundleOf = (bytes: Buffer) => ({ bytes: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "maintenance.auto=false", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], {
  cwd, encoding: "utf-8", env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH }, stdio: "pipe",
}).trim();

export const checkout = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "peon-box-"));
  const work = path.join(dir, "work");
  git(dir, "init", "-b", `box/${jobId}`, "work");
  const commit = async (msg: string) => {
    await writeFile(path.join(work, "file"), msg);
    git(work, "add", "file");
    git(work, "commit", "-m", msg);
    return git(work, "rev-parse", "HEAD");
  };
  const base = await commit("start");
  git(dir, "clone", "--no-local", work, "source");
  const source = path.join(dir, "source");
  const head = await commit("change");
  const bundle = async (from: string, ...extra: string[]) => {
    git(work, "bundle", "create", "packet.bundle", `${from}..box/${jobId}`, ...extra);
    return await readFile(path.join(work, "packet.bundle"));
  };
  const bytes = await bundle(base);
  return { base, bundle, bytes, commit, dir, head, source, work };
};

const usage = { cacheRead: 0, cacheWrite: 0, input: 100, output: 50, total: 150 };
const Request = Schema.fromJsonString(Schema.Struct({ discardWorkspace: Schema.optionalKey(Schema.Literal(true)), landedHead: Schema.optionalKey(Schema.String), peonId: Schema.String, requestId: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String) }));
const denied = (code: string) => ({ _tag: "PeonRefused", code, reason: code });
export const fixture = async () => {
  const files = await checkout();
  const { base, bytes, head, source } = files;
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const template = { name: "full", version: 2 };
  const resolvedTemplate = { hibernateAfter: 600, limits: { cpus: 2, memory: "4g", pids: 2048, tmp: "1g" }, model: "opus", suspendAfter: 60, thinking: "high", tools: "all", warm: { docs: [] }, workspace: { repo, sha: base } };
  const bundle = bundleOf(bytes);
  const message = { base, bundleSha256: bundle.sha256, checks: [{ name: "unit", outcome: "pass" }], head, turn: "" };
  const turns = new Map<string, string>();
  const boxes = new Set<string>();
  const calls: { body: unknown; method: string }[] = [];
  const state: {
    alive: boolean; bundle: ReturnType<typeof bundleOf>; exit: number; fault: string | null; hibernated: boolean; last: string;
    lost: "" | "before" | "after"; operation: string; pending: string; refusal: Response | null; refuseMethod: string; replica: boolean; sleep: number;
  } = {
    alive: true, bundle, exit: 0, fault: null, hibernated: false, last: "", lost: "", operation: "prompt", pending: "", refusal: null, refuseMethod: "inspectPeon", replica: false, sleep: 0,
  };
  const finish = (words = "Fixed clock") => {
    state.last = `${words}\n${JSON.stringify(message)}`;
    state.pending = "";
  };
  const prompt = (requestId: string, text: string) => {
    if (state.lost === "before") {throw new Error("lost");}
    if (state.pending && state.pending !== requestId) {return Response.json({ _tag: "PeonRefused", reason: "Peon already has pending prompt" }, { status: 422 });}
    // Worker conflict refuses idle suspension before recording the prompt, so the same ID can retry.
    if (state.sleep > 0) {
      state.sleep -= 1;
      return Response.json({ ...denied("IdleSuspendPending"), retryAt: Date.now() + 1 }, { status: 422 });
    }
    // Like Boxes.request, remember the failure too. A lost HTTP response doesn't undo admission.
    if (!turns.has(requestId)) {
      turns.set(requestId, text);
      if (text.includes("fail me")) {state.fault = "PromptFailed";}
      else {
        state.fault = null;
        state.pending = requestId;
        message.turn = requestId.slice(-16);
      }
    }
    if (turns.get(requestId)?.includes("fail me") === true) {return Response.json(denied("PromptFailed"), { status: 422 });}
    return null;
  };
  const destroy = (discard: boolean, landedHead: string | undefined) => {
    // Destroy bypasses Boxes.request receipts. A refusal leaves a fault but no replay receipt.
    if (!state.replica) {
      state.fault = "Box destroy returned HTTP 409 (ReplicaPending). internal details";
      return Response.json(denied("ReplicaPending"), { status: 422 });
    }
    if (!discard && landedHead !== head) {
      return Response.json({ ...denied("WorkspaceUnlanded"), reason: "Git could not verify the landed commit and workspace history." }, { status: 422 });
    }
    state.alive = false;
    if (state.lost === "after") {throw new Error("lost");}
    return null;
  };
  const respond: typeof fetch = async (input, init) => {
    const method = new URL(urlText(input)).pathname.slice(1);
    const body = bodyText(init);
    calls.push({ body: JSON.parse(body), method });
    const { discardWorkspace, landedHead, peonId, requestId = "", text = "" } = Schema.decodeSync(Request)(body);
    if (state.refusal && state.refuseMethod === method) {return state.refusal.clone();}
    if (method === "spawnPeon") {
      boxes.add(peonId);
      const overrides = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ overrides: Schema.Struct({ workspace: Schema.Struct({ repo: Schema.String, sha: Schema.String }) }) })))(body);
      resolvedTemplate.workspace = overrides.overrides.workspace;
    }
    if (!boxes.has(peonId)) {return await jsonResponse({ _tag: "PeonRefused", reason: "Unknown peon" }, 422);}
    if (method === "promptPeon") {
      const failure = prompt(requestId, text);
      if (state.lost === "after") {throw new Error("lost");}
      if (failure) {return failure;}
    }
    if (method === "destroyPeon") {
      const failure = destroy(discardWorkspace === true, landedHead);
      if (failure) {return failure;}
    }
    if (method === "readPeonBundle") {return await jsonResponse(state.bundle);}
    const index = { owner: "did:web:example.invalid", peonId, template, updatedAt: 1 };
    if (!state.alive) {return await jsonResponse({ ...index, destroyedAt: 2, state: "destroyed" });}
    const lastTurn = state.last ? { exit: state.exit, model: "opus", output: state.last, thinking: "high", toolCalls: [], usage, wallMs: 123 } : null;
    const pending = state.pending ? { kind: state.operation, requestId: state.pending } : null;
    const idle = state.hibernated ? "hibernated" : "idle";
    return await jsonResponse({ ...index, bytes: null, fault: state.fault, lastTurn, pending, resolvedTemplate, state: pending ? "running" : idle, usage });
  };
  const options = Effect.succeed({ audience: "test", endpoint: "https://example.invalid/", fetch: respond, signer: Effect.succeed({ did: "did:web:example.invalid", key: privateKey }) });
  const call = async (args: object, desk = "example/desk") => {
    const reply = await executeBox({ jobId, ...args }, source, desk, options);
    return reply.content.map((part) => part.text).join("\n");
  };
  const run = { action: "run", base, brief: "Fix clock", checks: ["pnpm test"], repo };
  return { ...files, boxes, call, calls, finish, message, run, state, turns };
};
