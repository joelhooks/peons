import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { Effect, Schema } from "effect";

import { refused } from "./box-host.ts";
import { ensureDir } from "./output-file.ts";

export const Commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const Bundle = Schema.Struct({ bytes: Schema.String, sha256: Digest, size: Schema.Int });
export const Delivery = Schema.fromJsonString(Schema.Struct({
  base: Commit, bundleSha256: Digest,
  checks: Schema.Array(Schema.Struct({ name: Schema.String.check(Schema.isPattern(/^[^\p{Cc}]{1,160}$/u)), outcome: Schema.Literals(["pass", "fail", "skip"]) })).check(Schema.isMaxLength(32)),
  head: Commit, turn: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u)),
}));
type Packet = typeof Delivery.Type;
const bad = (why: string) => refused(why, "call send to rebuild the one-commit bundle and last JSON line, then result", "BundleRejected");
const limit = 5 * 1024 * 1024;

const unpack = (raw: unknown, packet: Packet, jobId: string) => {
  if (!Schema.is(Bundle)(raw)) {throw bad("readPeonBundle returned invalid metadata");}
  if (raw.size > limit || raw.bytes.length > 4 * Math.ceil(limit / 3)) {throw bad("the bundle exceeds 5 MiB");}
  const bytes = Buffer.from(raw.bytes, "base64");
  if (bytes.toString("base64") !== raw.bytes || bytes.length !== raw.size || bytes.length > limit) {throw bad("bundle encoding or byte count differs");}
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== raw.sha256 || sha256 !== packet.bundleSha256) {throw bad("bundle SHA-256 differs from the service or last message");}
  // Permit only the v2 header produced by the job template. No arbitrary ref names, capabilities or additional prerequisites.
  const end = bytes.indexOf("\n\n");
  if (end === -1 || end > 8192) {throw bad("not a Git bundle header");}
  const [version, prerequisite, advertised, ...extra] = bytes.subarray(0, end).toString("latin1").split("\n");
  if (version !== "# v2 git bundle" || bytes.subarray(0, end).includes(0)) {throw bad("expected a Git v2 bundle");}
  if (prerequisite?.startsWith(`-${packet.base} `) !== true) {throw bad("bundle prerequisite differs from the pinned base");}
  if (extra.length || advertised !== `${packet.head} refs/heads/box/${jobId}` || packet.head === packet.base) {throw bad("expected one new box branch matching the last message head");}
  const pack = bytes.subarray(end + 2);
  // Git pack v2 carries a SHA-1 trailer; index-pack on stdin alone tolerates trailing bytes.
  if (!createHash("sha1").update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20))) {throw bad("the bundle pack is damaged (trailer mismatch)");}
  return { bytes, pack, sha256 };
};

// The checkout only tells us where its objects live. All untrusted input goes to a fresh bare repo,
// with no inherited Git configuration, hooks, lazy fetching, replacements or writable desk refs.
const git = async (cwd: string, args: string[], input?: Buffer) => await Effect.runPromise(Effect.callback<string, Error>((resume) => {
  const child = execFile("git", ["--no-lazy-fetch", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf-8", env: { GIT_ALLOC_LIMIT: "128m", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH },
    killSignal: "SIGKILL", maxBuffer: 1024 * 1024, timeout: 15_000,
  }, (failed, stdout) => {resume(failed === null ? Effect.succeed(stdout.trim()) : Effect.fail(failed));});
  child.stdin?.on("error", () => {
    // index-pack may reject before consuming stdin; check its exit instead.
  }).end(input);
}));

export const manualClose = "only after checking the content landed and keeping the bundle file, call close with discard: true";

export const verifyLanding = async (repo: string, head: string, landedHead: string) => {
  const hasCommit = async (sha: string) => await git(repo, ["cat-file", "-t", sha]).catch(() => null) === "commit";
  if (!await hasCommit(head)) {
    throw refused(`the checkout lacks box commit ${head}; cannot prove it is part of landedHead ${landedHead}`, `fetch ${head} and repeat close; if never imported, ${manualClose}`);
  }
  if (head === landedHead) {return;}
  if (!await hasCommit(landedHead)) {
    throw refused(`the checkout lacks landedHead commit ${landedHead}`, `fetch ${landedHead} into the checkout and repeat close`);
  }
  try {
    await git(repo, ["merge-base", "--is-ancestor", head, landedHead]);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) {
      throw refused(`box commit ${head} is not part of landedHead ${landedHead}`, manualClose);
    }
    throw refused(`Git could not compare ${head} with ${landedHead}`, "check the checkout and fetch missing history, then repeat close");
  }
};

const verify = async (dir: string, repo: string, packet: Packet, pack: Buffer) => {
  try {
    const objects = await git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    if (!path.isAbsolute(objects) || /[\r\n]/u.test(objects)) {throw new Error("invalid object path");}
    await git(dir, ["init", "--bare", "--template="]);
    await writeFile(path.join(dir, "objects/info/alternates"), `${objects}\n`);
    await git(dir, ["update-ref", "refs/heads/base", packet.base]);
  } catch {
    throw refused("the local checkout lacks the pinned base or is unreadable", `fetch ${packet.base} into the source checkout yourself, then call result with checkout`);
  }
  let listing: string;
  try {
    await git(dir, ["bundle", "verify", "packet.bundle"]);
    // bundle verify checks prerequisites, not the pack. Index and check the objects here only.
    const indexed = await git(dir, ["index-pack", "--strict", "--fix-thin", "--stdin", "--threads=1"], pack);
    const hash = /^pack\s+(?<hash>[0-9a-f]{40})$/u.exec(indexed)?.groups?.hash;
    if (hash === undefined) {throw new Error("missing index");}
    listing = await git(dir, ["verify-pack", "-v", `objects/pack/pack-${hash}.idx`]);
  } catch {
    throw bad("Git rejected the bundle or could not validate its pack");
  }
  const commits = listing.split("\n").filter((line) => /^[a-f0-9]{40} commit /u.test(line));
  if (commits.length > 1) {
    throw refused(`the bundle contains ${commits.length} commits`, "call send to combine them into one commit on the pinned base and rebuild the bundle, then result", "BundleRejected");
  }
  if (commits[0]?.startsWith(`${packet.head} `) !== true) {throw bad("the pack does not contain the reported commit");}
  const parents = await git(dir, ["rev-list", "--parents", "-1", packet.head]);
  if (parents !== `${packet.head} ${packet.base}`) {throw bad("the new commit is not directly on the pinned base");}
};

export const collect = async (raw: unknown, packet: Packet, jobId: string, repo: string, cwd: string) => {
  const { bytes, pack, sha256 } = unpack(raw, packet, jobId);
  const root = await ensureDir(path.join(cwd, ".peons"));
  const boxes = await ensureDir(path.join(root, "boxes"));
  const output = await ensureDir(path.join(boxes, jobId));
  const target = path.join(output, `${packet.head}-${sha256.slice(0, 12)}.bundle`);
  const dir = await mkdtemp(path.join(output, ".verify-"));
  try {
    const file = path.join(dir, "packet.bundle");
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    await verify(dir, repo, packet, pack);
    try {
      await link(file, target);
    } catch {
      const info = await lstat(target);
      const existing = info.isFile() && info.size === bytes.length ? await readFile(target) : null;
      if (!existing || !existing.equals(bytes)) {throw refused("another file occupies the bundle path", "check the existing file before repeating result");}
    }
    return { path: target, sha256 };
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
};
