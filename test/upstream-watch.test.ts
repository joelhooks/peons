// Upstream watch: cursor rules, settling, and the sweep lock. No network: GitHub is a fake keyed by path.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { readMovement } from "../upstream-watch/evidence.ts";
import type { Cursor, RepoInfo } from "../upstream-watch/evidence.ts";
import { GithubError } from "../upstream-watch/github.ts";
import type { Github } from "../upstream-watch/github.ts";
import { LOCK_BUSY, LOCK_HELD_ENV, runUnderLock } from "../upstream-watch/lock.ts";
import { settle } from "../upstream-watch/settle.ts";
import type { RepoOutcome } from "../upstream-watch/settle.ts";

const NOW = "2026-12-07T15:30:00.000Z";
const LAST = "2026-12-06T15:30:00.000Z";
const LOOKBACK = "2026-11-30T15:30:00.000Z";
const A = "a".repeat(40);
const B = "b".repeat(40);

const repo = (over: Partial<RepoInfo> = {}): RepoInfo => ({
  archived: false,
  created_at: "2025-01-01T00:00:00Z",
  default_branch: "dev",
  description: null,
  fork: false,
  full_name: "acme/tool",
  html_url: "https://github.com/acme/tool",
  name: "tool",
  pushed_at: "2026-12-06T10:00:00Z",
  ...over,
});

const commit = (sha: string, date: string, parents: string[] = [A]) => ({
  commit: { author: { date, name: "dev" }, message: `change ${sha.slice(0, 4)}` },
  html_url: `https://github.com/acme/tool/commit/${sha}`,
  parents: parents.map((p) => ({ sha: p })),
  sha,
});

type Handler = (path: string) => unknown;
type Body = Handler | object | null;
/** A fake Github: `routes` maps a path prefix to a JSON body, or to a function that may throw. */
const fakeGithub = (routes: Record<string, Body>) => {
  const seen: string[] = [];
  const find = (path: string): unknown => {
    seen.push(path);
    const [key] = Object.keys(routes).filter((k) => path.startsWith(k)).toSorted((x, y) => y.length - x.length);
    if (key === undefined) {
      throw new Error(`fake GitHub has no route for ${path}`);
    }
    const value = routes[key];
    return typeof value === "function" ? value(path) : value;
  };
  const gh: Github = {
    calls: () => seen.length,
    // The fake hands back whatever JSON the test routed; the generic only mirrors the real port.
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion
    get: async <T,>(path: string) => await Promise.resolve({ data: find(path) as T, status: 200 }),
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion
    list: async <T,>(path: string) => await Promise.resolve({ complete: true, items: find(path) as T[] }),
    remaining: () => null,
  };
  return { gh, seen };
};

const cursor: Cursor = { branch: "dev", checkedAt: LAST, headSha: A, releaseIds: [1], tags: ["v1.0.0"], tagsComplete: true };

describe("upstream-watch cursor rules", () => {
  it("an HTTP error fails the repo instead of reading as no movement, and settling keeps its cursor", async () => {
    const { gh } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: A } },
      "/repos/acme/tool/releases": () => {
        throw new GithubError("/repos/acme/tool/releases", 503);
      },
    });
    await expect(readMovement(gh, repo(), cursor, LOOKBACK, NOW)).rejects.toBeInstanceOf(GithubError);
    const outcomes = new Map<string, RepoOutcome>([["acme/tool", { kind: "error" }]]);
    expect(settle({ dryRun: false, outcomes, prior: { "acme/tool": cursor }, published: true })["acme/tool"]).toBe(cursor);
  });

  it("catches a commit dated before the last sweep but pushed after it, by comparing SHAs", async () => {
    const late = commit(B, "2026-12-03T00:00:00Z");
    const { gh, seen } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: B } },
      [`/repos/acme/tool/compare/${A}...${B}`]: { commits: [late], files: [{ additions: 3, deletions: 1, filename: "src/a.ts", patch: "@@ -1 +1 @@", status: "modified" }], html_url: "https://github.com/acme/tool/compare/x", status: "ahead", total_commits: 1 },
      "/repos/acme/tool/releases": [],
      "/repos/acme/tool/tags": [{ commit: { sha: A }, name: "v1.0.0" }],
    });
    const { movement, next } = await readMovement(gh, repo({ pushed_at: "2026-12-07T01:00:00Z" }), cursor, LOOKBACK, NOW);
    expect(movement?.commits.map((c) => c.sha)).toEqual([B]);
    expect(movement?.patches.join("")).toContain("src/a.ts");
    expect(next.headSha).toBe(B);
    // No date-windowed commit listing was needed.
    expect(seen.some((p) => p.includes("/commits?"))).toBe(false);
  });

  it("catches a release published on an old tag even when pushed_at has not moved", async () => {
    const { gh, seen } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: A } },
      "/repos/acme/tool/releases": [
        { body: "notes", draft: false, html_url: "https://github.com/acme/tool/releases/v1.0.0", id: 2, name: "v1.0.0", prerelease: false, published_at: "2026-12-07T09:00:00Z", tag_name: "v1.0.0" },
        { body: "", draft: false, html_url: "https://github.com/acme/tool/releases/v0.9.0", id: 1, name: "v0.9.0", prerelease: false, published_at: "2026-11-01T09:00:00Z", tag_name: "v0.9.0" },
      ],
    });
    const { movement, next } = await readMovement(gh, repo({ pushed_at: "2026-12-01T00:00:00Z" }), cursor, LOOKBACK, NOW);
    expect(movement?.releases.map((r) => r.id)).toEqual([2]);
    expect(movement?.commits).toEqual([]);
    expect(next.releaseIds).toEqual(expect.arrayContaining([1, 2]));
    expect(seen.some((p) => p.includes("/tags"))).toBe(false);
  });

  it("reports a new tag by name against a complete tag set", async () => {
    const { gh } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: A } },
      "/repos/acme/tool/releases": [],
      "/repos/acme/tool/tags": [{ commit: { sha: A }, name: "v1.0.1" }, { commit: { sha: A }, name: "v1.0.0" }],
    });
    const { movement } = await readMovement(gh, repo({ pushed_at: "2026-12-07T01:00:00Z" }), cursor, LOOKBACK, NOW);
    expect(movement?.newTags).toEqual(["v1.0.1"]);
  });

  it("does not report old tags as new when the cursor kept only part of the tag list", async () => {
    const partial: Cursor = { branch: "dev", checkedAt: LAST, headSha: null, tags: ["v2.0.0"] };
    const { gh } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: A } },
      "/repos/acme/tool/commits?": [],
      "/repos/acme/tool/releases": [],
      "/repos/acme/tool/tags": [{ commit: { sha: A }, name: "v2.0.0" }, { commit: { sha: "d".repeat(40) }, name: "v0.1.0" }],
    });
    const { movement, next } = await readMovement(gh, repo(), partial, LOOKBACK, NOW);
    expect(movement).toBeNull();
    expect(next.tagsComplete).toBe(true);
    expect(next.headSha).toBe(A);
  });

  it("reports nothing when head, releases and tags are unchanged", async () => {
    const { gh } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: A } },
      "/repos/acme/tool/releases": [{ body: "", draft: false, html_url: "u", id: 1, name: "v0.9.0", prerelease: false, published_at: "2026-11-01T09:00:00Z", tag_name: "v0.9.0" }],
    });
    const { movement } = await readMovement(gh, repo({ pushed_at: "2026-12-01T00:00:00Z" }), cursor, LOOKBACK, NOW);
    expect(movement).toBeNull();
  });

  it("gives a brand-new repo real files from per-commit reads when the window reaches the root commit", async () => {
    const root = commit(B, "2026-12-05T00:00:00Z", []);
    const { gh } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: B } },
      "/repos/acme/tool/commits?": [root],
      [`/repos/acme/tool/commits/${B}`]: { ...root, files: [{ additions: 40, deletions: 0, filename: "src/main.rs", patch: "@@ +1,40 @@", status: "added" }] },
      "/repos/acme/tool/releases": [],
      "/repos/acme/tool/tags": [],
    });
    const { movement } = await readMovement(gh, repo({ created_at: "2026-12-05T00:00:00Z" }), undefined, LOOKBACK, NOW);
    expect(movement?.isNewRepo).toBe(true);
    expect(movement?.files.map((f) => f.name)).toEqual(["src/main.rs"]);
    expect(movement?.patches.join("")).toContain("src/main.rs");
  });

  it("falls back to a dated window and says so when the last seen head was force-pushed away", async () => {
    const { gh } = fakeGithub({
      "/repos/acme/tool/branches/": { commit: { sha: B } },
      [`/repos/acme/tool/compare/${A}...${B}`]: null,
      "/repos/acme/tool/commits?": [commit(B, "2026-12-07T00:00:00Z", ["c".repeat(40)])],
      [`/repos/acme/tool/compare/${"c".repeat(40)}...${B}`]: { commits: [], files: [], html_url: "h", status: "ahead", total_commits: 1 },
      "/repos/acme/tool/releases": [],
      "/repos/acme/tool/tags": [],
    });
    const { movement } = await readMovement(gh, repo(), cursor, LOOKBACK, NOW);
    expect(movement?.commits).toHaveLength(1);
    expect(movement?.notes.join(" ")).toContain("history rewritten");
  });
});

describe("upstream-watch settle", () => {
  const next: Cursor = { ...cursor, checkedAt: NOW, headSha: B };
  const prior = { "acme/tool": cursor };
  const moved = (judged: boolean, mailOk: boolean) => new Map<string, RepoOutcome>([["acme/tool", { judged, kind: "moved", mailOk, next }]]);

  it("advances a judged, mailed repo after a verified publish", () => {
    expect(settle({ dryRun: false, outcomes: moved(true, true), prior, published: true })["acme/tool"]).toBe(next);
  });
  it("advances a quiet repo", () => {
    expect(settle({ dryRun: false, outcomes: new Map([["acme/tool", { kind: "quiet", next }]]), prior, published: true })["acme/tool"]).toBe(next);
  });
  it.each([
    ["an unjudged repo", { dryRun: false, outcomes: moved(false, true), published: true }],
    ["a failed mail", { dryRun: false, outcomes: moved(true, false), published: true }],
    ["an unverified publish", { dryRun: false, outcomes: moved(true, true), published: false }],
    ["a dry run", { dryRun: true, outcomes: moved(true, true), published: true }],
  ])("keeps the cursor on %s", (_name, input) => {
    expect(settle({ ...input, prior })["acme/tool"]).toBe(cursor);
  });
  it("does not invent a cursor for an unjudged first-sight repo", () => {
    expect(settle({ dryRun: false, outcomes: moved(false, true), prior: {}, published: true })["acme/tool"]).toBeUndefined();
  });
});

describe("upstream-watch lock", () => {
  const dir = mkdtempSync(nodePath.join(process.env.TMPDIR ?? tmpdir(), "upwatch-lock-"));
  const lock = nodePath.join(dir, "sweep.lock");
  Reflect.deleteProperty(process.env, LOCK_HELD_ENV);

  it("runs when the lock is free, even if the lock file is empty", () => {
    writeFileSync(lock, "");
    expect(runUnderLock(lock, ["true"])).toBe(0);
  });

  it("stands down with 75 while another holder has the lock, and runs again once it is released", async () => {
    // Its own process group, so killing it also kills the sleep that inherits the lock.
    const holder = spawn("flock", [lock, "sleep", "30"], { detached: true, stdio: "ignore" });
    // Wait until the holder really has it.
    for (let i = 0; i < 50 && runUnderLock(lock, ["true"]) !== LOCK_BUSY; i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await delay(50);
    }
    expect(runUnderLock(lock, ["true"])).toBe(LOCK_BUSY);
    process.kill(-(holder.pid ?? 0), "SIGKILL");
    await once(holder, "exit");
    expect(runUnderLock(lock, ["true"])).toBe(0);
  });

  it("does not re-lock inside the child that already holds it", () => {
    process.env[LOCK_HELD_ENV] = lock;
    try {
      expect(runUnderLock(lock, ["false"])).toBeNull();
    } finally {
      Reflect.deleteProperty(process.env, LOCK_HELD_ENV);
    }
  });
});
