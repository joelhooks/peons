import { rm } from "node:fs/promises";

import { afterEach, beforeEach, expect, it } from "vitest";

import { fixture, git } from "./box-fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
  await f.call(f.run);
  f.finish();
  f.state.replica = true;
});
afterEach(async () => {await rm(f.dir, { force: true, recursive: true });});
const close = async (landedHead = f.head) => await f.call({ action: "close", landedHead });
const destroys = () => f.calls.filter(({ method }) => method === "destroyPeon");
const manual = (out: string) => {
  expect(destroys()).toHaveLength(0);
  for (const word of ["discard: true", "bundle", "content"]) {expect(out).toContain(word);}
};
const land = () => {
  git(f.source, "fetch", f.work, f.head);
  git(f.source, "merge", "--ff-only", f.head);
};

it("proves a merge locally and keys repeats by the box commit, even after hibernation and a later fault", async () => {
  const { source, work, head, state } = f;
  git(source, "fetch", work, head);
  git(source, "merge", "--no-ff", "-m", "merge box", head);
  const merge = git(source, "rev-parse", "HEAD");
  state.replica = false;
  expect(await close()).toContain("Not yet");
  expect(await close(merge)).toContain("Not yet");
  state.hibernated = true;
  state.replica = true;
  expect(await close(f.base)).toContain("not part");
  expect(destroys()).toHaveLength(2);
  expect(await close(merge)).toContain("Closed");
  const [first] = destroys();
  expect(first?.body).toMatchObject({ landedHead: head });
  expect(destroys()).toEqual([first, first, first]);
});

it("checks a fast-forward in the specified checkout, not cwd", async () => {
  expect(await f.call({ action: "close", checkout: "../work", landedHead: f.head })).toContain("Closed");
  expect(destroys()[0]?.body).toMatchObject({ landedHead: f.head });
});

it("refuses a squash even with identical files", async () => {
  git(f.source, "fetch", f.work, f.head);
  git(f.source, "merge", "--squash", f.head);
  git(f.source, "commit", "-m", "squash");
  const squash = git(f.source, "rev-parse", "HEAD");
  const out = await close(squash);
  manual(out);
  for (const part of [f.head, squash, "not part"]) {expect(out).toContain(part);}
  expect(await f.call({ action: "close", discard: true })).toContain("Closed");
});

it("names a missing landed commit", async () => {
  land();
  const missing = "b".repeat(40);
  const out = await close(missing);
  expect(out).toContain(`fetch ${missing}`);
  expect(destroys()).toHaveLength(0);
});

it.each(["base", "head"] as const)("does not import a missing box commit (landedHead: %s)", async (commit) => {
  const out = await close(f[commit]);
  manual(out);
  expect(out).toContain(`fetch ${f.head}`);
  expect(out).toContain(f[commit]);
  expect(() => git(f.source, "cat-file", "-e", f.head)).toThrow();
});

it.each(["", "no JSON", "bad hash"])("does not guess without a readable delivery: %s", async (last) => {
  land();
  f.state.last = last === "bad hash" ? JSON.stringify({ ...f.message, head: "HEAD" }) : last;
  const out = await close();
  manual(out);
  expect(out).toContain("delivery");
});

const unlanded = async (detail: string, evidence = "") => {
  land();
  f.state.refuseMethod = "destroyPeon";
  const reason = `Box example destroy returned HTTP 409 (WorkspaceUnlanded). ${detail} Supply a verified landedHead or explicitly authorize discardWorkspace: true.${evidence} Retry destroyPeon with landedHead (the landed commit) or discardWorkspace: true.`;
  f.state.refusal = Response.json({ _tag: "PeonRefused", code: "WorkspaceUnlanded", httpStatus: 409, reason }, { status: 422 });
  return await close();
};
it("recognizes only the stale main ref", async () => {
  const out = await unlanded('1 refs are not ancestors of landedHead: "refs/heads/main".', " Unlanded refs: refs/heads/main.");
  for (const part of ["#1001", "only refs/heads/main", "usually", "discard: true", "confirm"]) {expect(out).toContain(part);}
});
it.each(['2 refs are not ancestors of landedHead: "refs/heads/main", "refs/heads/private".', '11 refs are not ancestors of landedHead: "refs/heads/main", private.', "Unlanded paths: private/ReplicaPending."])("protects other work without echoing details: %s", async (reason) => {
  const out = await unlanded(reason);
  expect(out).toContain("send");
  expect(out).not.toMatch(/private|discard|operator/u);
});

it.each([" Unlanded paths: private.", " Unlanded refs: refs/heads/main, refs/heads/private."])("does not recommend discard with conflicting evidence: %s", async (evidence) => {
  const out = await unlanded('1 refs are not ancestors of landedHead: "refs/heads/main".', evidence);
  expect(out).toContain("send");
  expect(out).not.toMatch(/private|discard/u);
});

it("treats a gateway timeout during destroy as an unknown outcome", async () => {
  land();
  f.state.refuseMethod = "destroyPeon";
  f.state.refusal = Response.json({ error: "timed out" }, { status: 504 });
  const out = await close();
  expect(out).toContain("may have been closed");
  expect(out).toContain("repeat this exact call");
  expect(out).not.toContain("send");
});

it("accepts a tombstone without another destroy or local proof", async () => {
  f.state.alive = false;
  expect(await close()).toContain("Closed");
  expect(destroys()).toHaveLength(0);
});
it("repeats a lost destroy reply without suggesting a prompt", async () => {
  land();
  f.state.lost = "after";
  const out = await close();
  expect(out).toContain("may have been closed");
  expect(out).toContain("repeat this exact call");
  expect(out).not.toContain("call result");
  expect(await close()).toContain("Closed");
  expect(destroys()).toHaveLength(1);
});
