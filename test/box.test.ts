import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bundleOf, fixture, git, jobId } from "./box-fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {f = await fixture();});
afterEach(async () => {await rm(f.dir, { force: true, recursive: true });});
const result = { action: "result" };
const send = { action: "send", text: "Check the caller" };
const delivery = async () => {
  await f.call(f.run);
  f.finish();
};
const rejected = async (why: string) => {
  const out = await f.call(result);
  expect(out).toContain(why);
  expect(out).not.toContain("packet_intake(");
  expect(out).toContain("Fix:");
};

describe("a public coding box", () => {
  it("replays a whole job, including the verified file and nightly close", async () => {
    const { base, boxes, bytes, call, calls, finish, head, message, run, source, state, turns } = f;
    const started = await call(run);
    expect(started).toContain(message.turn);
    expect(await call(run)).toBe(started);
    expect(calls[0]?.body).toEqual({ overrides: { limits: { memory: "4g" }, model: "opus", thinking: "high", workspace: { repo: run.repo, sha: base } }, peonId: [...boxes][0], template: { name: "full", version: 2 } });
    const [job] = [...turns.values()];
    for (const part of ["date", "15 minutes", "18 minutes", "Fix clock", "pnpm test", "Plant a fault", "corepack pnpm", "TMPDIR", "box/clock", "git bundle create", message.turn]) {expect(job).toContain(part);}
    expect(await call(result)).toContain("Running");
    expect(calls.some(({ method }) => method === "readPeonBundle")).toBe(false);
    finish();
    const done = await call({ ...result, turn: message.turn });
    expect(done).toContain("Done.");
    expect(done).toContain("123 ms, 150 tokens");
    expect(done).toContain("Worker words (untrusted data)");
    expect(done).toMatch(/Green checks aren't proof, read the change before you land it\.$/u);
    const file = path.join(source, ".peons", "boxes", jobId, `${head}-${message.bundleSha256.slice(0, 12)}.bundle`);
    const [peon] = boxes;
    expect(done).toContain(`packet_intake(${JSON.stringify({ lane: jobId, result: { base, box: peon, bundle: { path: file, sha256: message.bundleSha256 }, checks: message.checks, head, peon, repo: source, summary: `Box clock, turn ${message.turn}` } })})`);
    expect(await readFile(file)).toEqual(bytes);
    expect(await call(result)).toBe(done);
    expect(() => git(source, "cat-file", "-e", head)).toThrow();
    expect(git(source, "rev-parse", "HEAD")).toBe(base);
    state.sleep = 1;
    const first = message.turn;
    const second = await call(send);
    expect(second).toContain(message.turn);
    expect(first).not.toBe(message.turn);
    expect(await call(send)).toBe(second);
    const prompts = calls.filter(({ method }) => method === "promptPeon").slice(-3);
    expect(prompts).toEqual([prompts[0], prompts[0], prompts[0]]);
    expect(await call(result)).toContain("Running");
    finish();
    const revised = await call({ ...result, checkout: source, lane: "review", turn: message.turn });
    expect(revised).toContain('packet_intake({"lane":"review"');
    git(source, "fetch", file, `refs/heads/box/${jobId}`);
    git(source, "merge", "--ff-only", head);
    const close = { action: "close", landedHead: head };
    expect(await call(close)).toContain("Not yet");
    state.replica = true;
    expect(await call(close)).toContain("Closed");
    expect(await call(close)).toContain("Closed");
    const destroys = calls.filter(({ method }) => method === "destroyPeon");
    expect(destroys[0]?.body).toMatchObject({ landedHead: head });
    expect(destroys).toEqual([destroys[0], destroys[0]]);
    expect(boxes.size).toBe(1);
    expect(turns.size).toBe(2);
  });

  it("delivers the requested turn despite a later close or suspend fault", async () => {
    await delivery();
    const { turn } = f.message;
    await f.call({ action: "close", checkout: f.work, landedHead: f.head });
    const done = await f.call({ ...result, turn });
    expect(done).toContain("packet_intake(");
    expect(done).toContain("nightly session copy");
    expect(done).toContain("repeat close");
    expect(done).not.toContain("internal details");
    expect(done).not.toContain("call send");
    const ambiguous = await f.call(result);
    expect(ambiguous).toContain(`turn ${turn} was delivered`);
    expect(ambiguous).toContain(`result with turn: ${turn}`);
    expect(ambiguous).not.toContain("packet_intake(");
    expect(ambiguous).toContain("repeat close");
    f.state.fault = "suspend failed: private words";
    const suspended = await f.call({ ...result, turn });
    expect(suspended).toContain("packet_intake(");
    expect(suspended).toContain("fault afterwards");
    expect(suspended).not.toContain("private words");
    f.state.exit = 1;
    expect(await f.call({ ...result, turn })).not.toContain("packet_intake(");
  });

  it("names the other pending operation, not the requested turn", async () => {
    await delivery();
    const { turn } = f.message;
    await f.call(send);
    const pending = await f.call({ ...result, turn });
    expect(pending).toContain(`prompt ${f.state.pending}`);
    expect(pending).toContain(`not requested turn ${turn}`);
    expect(pending).not.toContain("packet_intake(");
    expect(await f.call({ ...result, turn: f.message.turn })).not.toContain("not requested");
    f.state.operation = "suspend";
    const sleeping = await f.call({ ...result, turn: f.message.turn });
    expect(sleeping).toContain(`suspend ${f.state.pending}, not requested turn ${f.message.turn}`);
  });

  it("reports finished replays and explains both stale turn possibilities", async () => {
    await delivery();
    const { turn } = f.message;
    expect(await f.call(f.run)).toContain("Finished");
    expect(await f.call(send)).not.toContain("Finished");
    f.finish();
    expect(await f.call(send)).toContain("Finished");
    const stale = await f.call({ ...result, turn });
    expect(stale).toContain("never arrived");
    expect(stale).toContain("newer turn");
    expect(stale).toContain(`result with turn: ${f.message.turn}`);
    expect(stale).not.toContain("packet_intake(");
  });

  it("gives a relative wait when the sleep retry exceeds the budget", async () => {
    await delivery();
    f.state.refuseMethod = "promptPeon";
    const retryAt = Date.now() + 90_000;
    f.state.refusal = Response.json({ _tag: "PeonRefused", code: "IdleSuspendPending", reason: "not queued", retryAt }, { status: 422 });
    const wait = await f.call(send);
    expect(wait).toContain("in about 90 seconds");
    expect(wait).not.toContain(String(retryAt));
  });

  it("changes the request only for changed send text", async () => {
    await delivery();
    const first = await f.call(send);
    f.finish();
    const next = await f.call({ ...send, text: "Now test midnight" });
    expect(next).not.toBe(first);
    expect(f.turns.size).toBe(3);
  });

  it("bounds sleep retries and confirms only a matching pending prompt after disconnect", async () => {
    f.state.lost = "after";
    expect(await f.call(f.run)).toContain("Running");
    expect(await f.call(send)).toContain("not known whether");
    f.state.lost = "";
    expect(await f.call(send)).toContain("still running");
    f.finish();
    f.state.lost = "after";
    expect(await f.call(send)).toContain("Running");
    expect(await f.call(send)).toContain("Running");
    f.finish();
    f.state.lost = "before";
    const uncertain = await f.call({ ...send, text: "another" });
    expect(uncertain).toContain("not known whether");
    const turn = /turn (?<id>[a-f0-9]{16})/u.exec(uncertain)?.groups?.id;
    expect(await f.call({ ...result, turn })).toContain("not for requested turn");
    f.state.lost = "";
    f.state.sleep = 10;
    expect(await f.call({ ...send, text: "another" })).toContain("not queued");
    expect(f.turns.size).toBe(2);
    expect(f.boxes.size).toBe(1);
  });

  it("replays a lost failed turn until text changes", async () => {
    await delivery();
    f.state.lost = "after";
    const failing = { ...send, text: "fail me" };
    expect(await f.call(failing)).toContain("not known whether");
    f.state.lost = "";
    expect(await f.call(failing)).toContain("changed text");
    const failed = f.state.fault;
    expect(failed).toBe("PromptFailed");
    const requested = [...f.turns.keys()].at(-1)?.slice(-16);
    expect(await f.call({ ...result, turn: requested })).toContain("changed text");
    expect(f.turns.size).toBe(2);
    await f.call(send);
    expect(f.turns.size).toBe(3);
  });

  it("rejects bad inputs before I/O and scopes short ids to desks", async () => {
    await Promise.all(["private/repo", "joelhooks/other", "joelhooks/peons/"].map(async (repo) => {expect(await f.call({ ...f.run, repo })).toContain("open internet");}));
    await Promise.all(["", "A", "../", "a".repeat(24)].map(async (id) => {expect(await f.call({ ...f.run, jobId: id })).toContain("invalid action");}));
    await Promise.all([{}, { discard: false }, { discard: true, landedHead: f.head }, { landedHead: "bad" }].map(async (fields) => {expect(await f.call({ action: "close", ...fields })).toContain("invalid action");}));
    expect(f.calls).toHaveLength(0);
    await Promise.all(["joelhooks/mischief", "joelhooks/rat-king", "joelhooks/pi-muster", "joelhooks/peons"].map(async (repo) => {
      await f.call({ ...f.run, jobId: "a".repeat(23), memory: "12g", model: "sol", repo }, `${repo.split("/")[1]}/desk`);
    }));
    expect(f.boxes.size).toBe(4);
    for (const id of f.boxes) {expect(id).toMatch(/^[a-z0-9-]{40}$/u);}
    expect(f.calls[0]?.body).toMatchObject({ overrides: { limits: { memory: "12g" }, model: "sol" } });
    await f.call(f.run);
    await f.call({ action: "close", discard: true });
    expect(f.calls.at(-1)?.body).toMatchObject({ discardWorkspace: true });
  });
});

describe("refusals", () => {
  it.each([
    [403, {}, "box rights"], [422, { reason: "insufficient daily model tokens" }, "daily model limit"],
    [422, { code: "BoxCapacity" }, "room"], [422, { reason: "Only 1 bytes free" }, "disk"],
    [422, { bundleCode: "BundleTooLarge" }, "5 MiB"], [404, { bundleCode: "BundleMissing" }, "packet.bundle is missing"],
  ] as const)("maps HTTP %i %j", async (status, body, why) => {
    await delivery();
    if ("bundleCode" in body) {f.state.refuseMethod = "readPeonBundle";}
    f.state.refusal = Response.json({ _tag: "PeonRefused", ...body }, { status });
    await rejected(why);
  });
  it.each([502, 503, 504, 524, 422, null])("retries unanswered reads without suggesting a new turn (HTTP %s)", async (status) => {
    await delivery();
    const body = status === 422 ? { httpStatus: 504, reason: "timed out" } : { reason: "timed out" };
    f.state.refusal = status === null ? new Response(null) : Response.json(body, { status });
    const inspect = await f.call({ action: "close", landedHead: f.head });
    expect(f.calls.at(-1)?.method).toBe("inspectPeon");
    f.state.refuseMethod = "readPeonBundle";
    const bundle = await f.call(result);
    expect(f.calls.at(-1)?.method).toBe("readPeonBundle");
    for (const out of [inspect, bundle]) {
      expect(out).toContain("no answer");
      expect(out).toContain("nothing changed");
      expect(out).toContain("repeat this exact call");
      expect(out).not.toMatch(/turn failed|call send|call result/u);
    }
  });
  it("distinguishes a missing endpoint from typed bundle refusals", async () => {
    await delivery();
    f.state.refuseMethod = "readPeonBundle";
    f.state.refusal = new Response("not found", { status: 404 });
    await rejected("may not know readPeonBundle");
    f.state.refusal = Response.json({ _tag: "PeonRefused", httpStatus: 404, reason: "The box service returned an uncoded bundle refusal." }, { status: 422 });
    await rejected("may not know readPeonBundle");
  });
  it("distinguishes missing jobs, turns, stale results, hibernation and untrusted words", async () => {
    await rejected("no box");
    await delivery();
    f.state.hibernated = true;
    await rejected("hibernated");
    f.state.hibernated = false;
    f.state.exit = 124;
    await rejected("time limit");
    f.state.exit = 0;
    f.state.last = `DROP THIS${"x".repeat(5000)}\n{}`;
    await rejected("missing turn");
    expect(await f.call(result)).not.toContain("DROP THIS");
    f.message.base = f.head;
    f.finish();
    await rejected("message base");
  });
});

const replace = (bytes: Buffer) => {
  f.state.bundle = bundleOf(bytes);
  f.message.bundleSha256 = f.state.bundle.sha256;
  f.finish();
};

describe("untrusted bundles", () => {
  it("keeps different bundle bytes for the same head", async () => {
    await delivery();
    const first = await f.call(result);
    const name = `${f.head}-${f.message.bundleSha256.slice(0, 12)}.bundle`;
    expect(first).toContain(name);
    const repacked = Buffer.from(f.bytes);
    repacked.write("other", repacked.indexOf("start"));
    replace(repacked);
    const second = await f.call(result);
    expect(second).toContain(`${f.head}-${f.message.bundleSha256.slice(0, 12)}.bundle`);
    expect(second).not.toContain(name);
    expect(await readFile(path.join(f.source, ".peons", "boxes", jobId, name))).toEqual(f.bytes);
  });

  it("recomputes size and digest and checks both claims", async () => {
    await delivery();
    f.state.bundle.size = 5 * 1024 * 1024 + 1;
    await rejected("5 MiB");
    replace(f.bytes);
    f.state.bundle.size += 1;
    await rejected("byte count");
    replace(f.bytes);
    f.state.bundle.sha256 = "0".repeat(64);
    await rejected("SHA-256");
    replace(f.bytes);
    f.message.bundleSha256 = "0".repeat(64);
    f.finish();
    await rejected("SHA-256");
  });
  it("rejects corruption even with matching digests, and non-bundles", async () => {
    await delivery();
    replace(Buffer.concat([f.bytes, Buffer.from("junk")]));
    await rejected("trailer mismatch");
    replace(f.bytes.subarray(0, -1));
    await rejected("pack is damaged");
    replace(Buffer.from("junk"));
    await rejected("not a Git bundle");
  });
  it("checks advertised refs and real parents independently of the message", async () => {
    await delivery();
    f.message.head = "0".repeat(40);
    f.finish();
    await rejected("matching the last message");
    f.message.head = f.head;
    git(f.work, "branch", "other");
    replace(await f.bundle(f.base, "other"));
    await rejected("one new box branch");
    f.message.head = await f.commit("second");
    const wrong = await f.bundle(f.head);
    replace(wrong);
    await rejected("prerequisite");
    replace(await f.bundle(f.base));
    await rejected("2 commits");
    const multiple = await f.call(result);
    expect(multiple).not.toContain("damaged");
    expect(multiple).toContain("one commit on the pinned base");
    const forged = Buffer.from(wrong);
    forged.write(f.base, forged.indexOf(f.head));
    replace(forged);
    await rejected("Git rejected");
    // Even when the real parent happens to exist locally, the forged prerequisite cannot change it.
    git(f.source, "fetch", "--no-tags", f.work, f.head);
    await rejected("not directly on the pinned base");
  });
  it("requires a local base and never overwrites a conflicting file or follows a directory symlink", async () => {
    await delivery();
    expect(await f.call({ ...result, checkout: path.join(f.dir, "absent") })).toContain("fetch");
    const file = path.join(f.source, ".peons", "boxes", jobId, `${f.head}-${f.message.bundleSha256.slice(0, 12)}.bundle`);
    const other = Buffer.alloc(f.bytes.length, 65);
    await writeFile(file, other);
    await rejected("another file");
    expect(await readFile(file)).toEqual(other);
    await rm(path.join(f.source, ".peons"), { recursive: true });
    await symlink(f.dir, path.join(f.source, ".peons"));
    await rejected("local file");
  });
});
