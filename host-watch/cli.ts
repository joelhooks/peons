#!/usr/bin/env node
// host-watch: durable shell-condition watches run by systemd user timers, mailed over Rat King.
//   host-watch arm [--json] < request.json     (or --request '<json>')
//   host-watch list [--json] [--owner <name>]
//   host-watch status <id> [--json]
//   host-watch cancel <id> [--json]
//   host-watch refresh <id>                    (rewrite units onto the current runner; keeps state)
//   host-watch run <id>                        (what the timer calls; one tick)
// State: $HOSTWATCH_ROOT (default ~/.local/state/host-watch)/<id>/{definition,state}.json, log.jsonl, unit.env; mode 0600.
// On new watches $HOSTWATCH_STATE_DIR belongs to the condition alone. Older watches share it
// with the runner, which owns state.json, definition.json, log.jsonl, unit.env and lock.
// Node builtins only: arm copies this file and core.ts to ~/.local/share/host-watch/runner-<sha>/
// and the units run that copy, so a watch survives the checkout that armed it.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import nodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  KILL_GRACE_SECONDS, LOOKUP_SECONDS, MAX_LOOKUPS, alarms, backoffMs, deliveries, deliveryReceipt, hasRoom, retryPlan, sendReceipt,
  NotAllowedError, PRIVILEGED, RefusedError, armRequestFrom, checkArgv, decide, define, delivered, endNotices, envFile, initialState, isDefinition, isState,
  mayActAs, migrateState, noticeHandedOff, noticeLost, plan, queue, randomId, remaining, reserve, SEND_TIMEOUT_SECONDS, serviceUnit, settle, startBudgetSeconds, timerUnit, unitName,
} from "./core.ts";
import type { ArmRequest, Awaiting, CheckResult, Definition, Delivery, Mail, State } from "./core.ts";

export interface ExecResult { readonly code: number | null; readonly timedOut: boolean; readonly stdout: string; readonly stderr: string }
export interface ExecOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  /** Aborting kills the command's whole process group. */
  readonly signal?: AbortSignal | undefined;
}
export type Exec = (argv: readonly string[], options?: ExecOptions) => Promise<ExecResult>;
/** An exclusive lock. lost aborts if the lock goes away before release (its holder died). */
export interface Held { readonly release: () => Promise<void>; readonly lost: AbortSignal }
/**
 * Take an exclusive lock on a file, waiting up to waitSeconds (0: don't wait). null means someone
 * else holds it. Aborting signal while waiting rejects and stops the wait.
 */
export type Lock = (file: string, waitSeconds: number, signal?: AbortSignal) => Promise<Held | null>;

export interface Bins {
  readonly node: string;
  readonly ratking: string;
  readonly systemctl: string;
  readonly shell: string;
  readonly ssh: string;
  readonly scope?: string | undefined;
}

/** Everything host-watch touches, so tests can point it at a temp dir and fake commands. */
export interface Host {
  readonly root: string;
  readonly unitDir: string;
  readonly installBase: string;
  readonly tmpDir: string;
  /** PATH for checks and sends under systemd: mise shims first. */
  readonly path: string;
  readonly hostname: string;
  readonly username: string;
  readonly now: () => number;
  readonly exec: Exec;
  readonly lock: Lock;
  readonly bins: Bins;
  /** Directory holding core.ts and cli.ts to install. */
  readonly sourceDir: string;
}

// ---------- child processes ----------

/** A child this process started: checks and sends (stopped first), and lock holders. */
interface Live { readonly stop: (signal: NodeJS.Signals) => void; readonly closed: Promise<boolean> }
const commands = new Set<Live>();
/** Resolves when the child has exited and its pipes have closed. Attaches the listener at once. */
const closedOf = async (child: ChildProcess) => {
  try {
    await once(child, "close");
    return true;
  } catch {
    return false;
  }
};
const ignoreError = (_error: Error) => {
  // Deliberately ignored; see the caller.
};
const lockHolders = new Set<Live>();

const within = async (promises: readonly Promise<unknown>[], ms: number) => {
  await Promise.race([Promise.all(promises), sleep(ms)]);
};

/**
 * Stop every child before this process goes: commands get SIGTERM, then SIGKILL after 2s, and
 * only then are the lock holders stopped, so no lock is released while a check is still running.
 */
export const stopChildren = async () => {
  for (const each of commands) {each.stop("SIGTERM");}
  await within([...commands].map(async (each) => await each.closed), 2000);
  for (const each of commands) {each.stop("SIGKILL");}
  await within([...commands].map(async (each) => await each.closed), 1000);
  for (const each of lockHolders) {each.stop("SIGKILL");}
  await within([...lockHolders].map(async (each) => await each.closed), 1000);
};

/**
 * Aborts when the CLI gets SIGTERM or SIGINT (a reboot, `systemctl stop`, TimeoutStartSec). A tick
 * stops on it: a check killed by our own shutdown is never an outcome, so nothing is decided,
 * saved or delivered after it.
 */
const shutdown = new AbortController();
let stopping: Promise<void> | undefined;

/**
 * The CLI's SIGTERM and SIGINT. Every signal, not just the first, lands here (process.on), so a
 * second SIGTERM during the grace window can't kill the runner before its checks. The first one
 * aborts shutdown, stops the children, then dies of the same signal.
 */
const onSignal = (name: NodeJS.Signals) => {
  shutdown.abort(new Error(`${name} received: this run stops without deciding or saving`));
  stopping ??= (async () => {
    try {
      await stopChildren();
    } finally {
      process.removeAllListeners("SIGTERM");
      process.removeAllListeners("SIGINT");
      process.kill(process.pid, name);
    }
  })();
};
export const handleSignals = () => {
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
};

const CAP = 64 * 1024;
const keepTail = (text: string) => (text.length > CAP ? text.slice(-CAP) : text);

export const execLive: Exec = async (argv, options = {}) => await new Promise((resolve) => {
  const [command, ...args] = argv;
  if (command === undefined) {resolve({ code: 127, stderr: "empty argv", stdout: "", timedOut: false }); return;}
  if (options.signal?.aborted === true) {resolve({ code: null, stderr: "aborted before start", stdout: "", timedOut: false }); return;}
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  const child = spawn(command, args, { cwd: options.cwd, detached: true, env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {stdout = keepTail(stdout + chunk);});
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {stderr = keepTail(stderr + chunk);});
  // The group may already be gone; ESRCH then means there is nothing left to stop.
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid !== undefined) {process.kill(-child.pid, signal);}
      return true;
    } catch {
      return false;
    }
  };
  const live: Live = { closed: closedOf(child), stop: (signal) => {killGroup(signal);} };
  commands.add(live);
  const onAbort = () => {killGroup("SIGKILL");};
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let fallback: NodeJS.Timeout | undefined;
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
    fallback = setTimeout(() => {killGroup("SIGKILL");}, KILL_GRACE_SECONDS * 1000).unref();
  }, options.timeoutMs);
  const done = (result: ExecResult) => {
    clearTimeout(timer);
    clearTimeout(fallback);
    commands.delete(live);
    options.signal?.removeEventListener("abort", onAbort);
    resolve(result);
  };
  child.on("error", (error) => {done({ code: 127, stderr: error.message, stdout, timedOut });});
  child.on("close", (code) => {done({ code, stderr, stdout, timedOut });});
});

const BUSY = 75;
/**
 * flock(1) held by a child: it locks, prints "locked", then blocks reading our stdin. Ending stdin
 * releases the lock. The kernel drops it when either process dies (crash, kill, reboot), so there is
 * no stale lock file and no PID to be reused. Node has no flock binding, so the child is the lock;
 * it is killed on abort and on SIGTERM/SIGINT, and if it dies while held, lost aborts.
 */
export const flockLock = (flock: string): Lock => async (file, waitSeconds, signal) => {
  signal?.throwIfAborted();
  const wait = waitSeconds <= 0 ? ["-n"] : ["-w", String(waitSeconds)];
  const child = spawn(flock, [...wait, "-E", String(BUSY), file, "/bin/sh", "-c", "echo locked; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "pipe"] });
  const live: Live = { closed: closedOf(child), stop: (name) => {child.kill(name);} };
  lockHolders.add(live);
  // Ending stdin after the holder died raises EPIPE; there is nothing left to release then.
  child.stdin.on("error", ignoreError);
  const lost = new AbortController();
  const outcome = Promise.withResolvers<Held | null>();
  let settled = false;
  let releasing = false;
  let stdout = "";
  let stderr = "";
  const onAbort = () => {
    child.kill("SIGKILL");
    if (!settled) {settled = true; outcome.reject(signal?.reason ?? new Error("aborted while waiting for the lock"));}
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {stderr += chunk;});
  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
    stdout += chunk;
    if (settled || !stdout.includes("locked\n")) {return;}
    settled = true;
    // Held: an abort from here on is the caller's to handle; it no longer kills the lock.
    signal?.removeEventListener("abort", onAbort);
    outcome.resolve({
      lost: lost.signal,
      release: async () => {releasing = true; child.stdin.end(); await live.closed;},
    });
  });
  child.on("error", (error) => {if (!settled) {settled = true; outcome.reject(error);}});
  child.on("close", (code) => {
    lockHolders.delete(live);
    signal?.removeEventListener("abort", onAbort);
    if (settled) {
      if (!releasing) {lost.abort(new Error("the lock holder died while the lock was held"));}
      return;
    }
    settled = true;
    if (code === BUSY) {outcome.resolve(null);} else {outcome.reject(new Error(`flock exited ${code ?? "by signal"}: ${stderr.trim()}`));}
  });
  return await outcome.promise;
};

const HARNESS_ENV = /^(?:RATKING_|PI_|HERDR_|CLAUDE|CODEX|MUSTER_|PEONS_DESK$|HOST_WATCH_OPERATOR$|ANTHROPIC_|OPENAI_)/u;
/** The environment for checks and sends: the service env without any harness or Rat King identity. */
export const cleanEnv = (env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {if (!HARNESS_ENV.test(key) && value !== undefined) {out[key] = value;}}
  return { ...out, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`, ...extra };
};

// ---------- files ----------

export const shortHostname = (host: Host) => host.hostname.split(".")[0] ?? "localhost";

const dirOf = (host: Host, id: string) => nodePath.join(host.root, id);
const lockFile = (host: Host, id: string) => nodePath.join(dirOf(host, id), "lock");
/** Create the lock file private before flock opens it (flock would create it with the caller's umask). */
const takeLock = async (host: Host, id: string, waitSeconds: number, signal?: AbortSignal) => {
  await writeFile(lockFile(host, id), "", { flag: "a", mode: 0o600 });
  return await host.lock(lockFile(host, id), waitSeconds, signal);
};
const unitPath = (host: Host, id: string, kind: "service" | "timer") => nodePath.join(host.unitDir, `${unitName(id)}.${kind}`);

const writePrivate = async (path: string, text: string) => {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, text, { mode: 0o600 });
  await rename(temp, path);
};

const readJson = async <T>(path: string, is: (raw: unknown) => raw is T, migrate: (raw: unknown) => unknown = (raw) => raw): Promise<T | null> => {
  try {
    const text = await readFile(path, "utf-8");
    const raw = migrate(JSON.parse(text));
    if (!is(raw)) {throw new RefusedError(`${path} is not a host-watch record`, "inspect the file; re-arm the watch if it is damaged");}
    return raw;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {return null;}
    throw error;
  }
};

export const loadDefinition = async (host: Host, id: string) => await readJson(nodePath.join(dirOf(host, id), "definition.json"), isDefinition);
export const loadState = async (host: Host, id: string) => await readJson(nodePath.join(dirOf(host, id), "state.json"), isState, migrateState);
const saveState = async (host: Host, id: string, state: State) => {await writePrivate(nodePath.join(dirOf(host, id), "state.json"), `${JSON.stringify(state, null, 2)}\n`);};

const LOG_CAP = 256 * 1024;
const log = async (host: Host, id: string, entry: Record<string, unknown>) => {
  const path = nodePath.join(dirOf(host, id), "log.jsonl");
  await appendFile(path, `${JSON.stringify({ at: new Date(host.now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
  const { size } = await stat(path);
  if (size > LOG_CAP) {
    const text = await readFile(path, "utf-8");
    const lines = text.trimEnd().split("\n");
    await writePrivate(path, `${lines.slice(-200).join("\n")}\n`);
  }
};

const readLog = async (host: Host, id: string, count: number) => {
  try {
    const text = await readFile(nodePath.join(dirOf(host, id), "log.jsonl"), "utf-8");
    return text.trimEnd().split("\n").filter((line) => line !== "").slice(-count);
  } catch {
    return [];
  }
};

// ---------- caller authority ----------

export type Caller = { readonly kind: "operator" } | { readonly kind: "desk"; readonly name: string };

const setValue = (value: string | undefined) => (value === undefined || value === "" ? undefined : value);
/** PEONS_DESK, then RATKING_NAME; empty counts as unset, and RATKING_NAME=off means no name. */
export const deskOf = (env: NodeJS.ProcessEnv) => setValue(env.PEONS_DESK) ?? (env.RATKING_NAME === "off" ? undefined : setValue(env.RATKING_NAME));

const armExample = `name=$(ratking whoami --json | jq -er 'select(.key.held) | .name') &&
PEONS_DESK="$name" host-watch arm <<JSON
{"owner":"$name","summary":"Report ready","message":"Read ~/report.ready","condition":"test -f ~/report.ready","intervalSeconds":60,"kind":"once"}
JSON`;
const usage = `usage: host-watch arm [--request <json>] | list [--owner <name>] | status <id> | cancel <id> | refresh <id> | run <id>   (add --json for JSON)
Wait for a file and mail yourself (requires jq; in T3, whoami can enroll this thread):
${armExample}
A send-only name needs a listening recipient in the JSON "to" list or nobody reads the mail.\n`;

/**
 * Who is calling the CLI. This is not a security boundary: the CLI runs as the same Unix user as
 * every desk, and anyone can set these variables. It keeps the defaults from handing out authority
 * by accident. A desk is PEONS_DESK, then RATKING_NAME (the tool's precedence). With neither, only
 * an explicit HOST_WATCH_OPERATOR=1 is an operator; anything else is refused.
 */
export const callerOf = (env: NodeJS.ProcessEnv): Caller => {
  const name = deskOf(env);
  if (name !== undefined) {return { kind: "desk", name };}
  if (env.HOST_WATCH_OPERATOR === "1") {return { kind: "operator" };}
  const identity = setValue(env.T3CODE_THREAD_ID) === undefined ? "Use your own Rat King name, not a parent desk's." : "The name belongs to this T3 thread; whoami can enroll it.";
  throw new NotAllowedError("no caller: this shell has no Rat King name", `${identity} Example (requires jq):\n${armExample}`);
};

const may = (caller: Caller, owner: string) => caller.kind === "operator" || mayActAs(caller.name, owner);
const authorize = (caller: Caller, owner: string, what: string) => {
  if (may(caller, owner)) {return;}
  throw new NotAllowedError(`${caller.kind === "desk" ? caller.name : "this caller"} may not ${what} for ${owner}`, `ask ${owner}, ${[...PRIVILEGED].join(" or ")}`);
};
/** cc reaches third parties in the owner's name; only an operator or a privileged desk may add it. */
const authorizeCc = (caller: Caller, cc: readonly string[] | undefined) => {
  if ((cc?.length ?? 0) === 0 || caller.kind === "operator" || PRIVILEGED.has(caller.name)) {return;}
  throw new NotAllowedError(`${caller.name} may not add cc; only ${[...PRIVILEGED].join(" or ")} may`, "drop cc and put recipients who must act in to");
};

// ---------- runner install ----------

const RUNNER_FILES = ["core.ts", "cli.ts"] as const;

/** Copy the runner into an immutable, content-addressed directory and return the cli path. */
export const installRunner = async (host: Host) => {
  const sources = await Promise.all(RUNNER_FILES.map(async (file) => [file, await readFile(nodePath.join(host.sourceDir, file), "utf-8")] as const));
  const digest = createHash("sha256");
  for (const [file, text] of sources) {digest.update(file).update("\0").update(text).update("\0");}
  const dir = nodePath.join(host.installBase, `runner-${digest.digest("hex").slice(0, 12)}`);
  const cli = nodePath.join(dir, "cli.ts");
  if (existsSync(cli)) {return cli;}
  const staging = `${dir}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await mkdir(staging, { mode: 0o700, recursive: true });
  for (const [file, text] of sources) {await writeFile(nodePath.join(staging, file), text, { mode: 0o600 });}
  await writeFile(nodePath.join(staging, "package.json"), '{ "type": "module", "private": true }\n', { mode: 0o600 });
  try {
    await rename(staging, dir);
  } catch (error) {
    await rm(staging, { force: true, recursive: true });
    if (!existsSync(cli)) {throw error;}
  }
  return cli;
};

// ---------- systemd ----------

const systemctl = async (host: Host, ...args: string[]) => await host.exec([host.bins.systemctl, "--user", ...args], { env: cleanEnv(process.env), timeoutMs: 30_000 });

/**
 * A tick that removes its own watch keeps its .service file: deleting the unit a running tick
 * belongs to and reloading makes systemd forget its TimeoutStartSec, so the 90 s default kills
 * any tick already older than that and marks a delivered watch failed (fleet issue #380).
 * The leftover file has no timer and is swept by the next arm.
 */
const removeUnits = async (host: Host, id: string, { fromOwnTick = false }: { readonly fromOwnTick?: boolean } = {}) => {
  await systemctl(host, "disable", "--now", `${unitName(id)}.timer`);
  await rm(unitPath(host, id, "timer"), { force: true });
  if (!fromOwnTick) {await rm(unitPath(host, id, "service"), { force: true });}
  await systemctl(host, "daemon-reload");
};

const SWEEP_LIMIT = 4;
const SWEEP_TIMEOUT_MS = 2000;
/** A watch that ended this long ago has no tick in flight and no plausible queued start. */
const SWEEP_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const sweepDue = async (host: Host, id: string) => {
  if (existsSync(unitPath(host, id, "timer"))) {return false;}
  const state = await loadState(host, id).catch(() => null);
  return state !== null && state.status !== "active" && state.endedAt !== null
    && host.now() - Date.parse(state.endedAt) >= SWEEP_MIN_AGE_MS;
};

/**
 * Remove .service files left by self-removing ticks. Only a watch whose own state ended over a day
 * ago qualifies: arm refuses to reuse such an id, so no timer can come back for it, and nothing
 * should still start it. The check and the unlink also happen under that watch's lock, taken
 * without waiting, and only after a clean "inactive" or "failed" read. Only due files spend the
 * lock/probe budget. Resume after the last attempt, even if the whole batch was busy or failed.
 */
const sweepOrphanServices = async (host: Host) => {
  const quick = async (...args: string[]) => await host.exec([host.bins.systemctl, "--user", ...args], { env: cleanEnv(process.env), timeoutMs: SWEEP_TIMEOUT_MS });
  const names = await readdir(host.unitDir).catch(() => [] as string[]);
  const cursor = nodePath.join(host.root, ".sweep-cursor");
  const after = await readFile(cursor, "utf-8").catch(() => "");
  names.sort();
  // The previous service may already be gone. Start at its successor and wrap once.
  const start = names.findIndex((name) => name > after);
  const prefix = unitName("");
  let removed = 0;
  let tried = 0;
  for (const name of start > 0 ? [...names.slice(start), ...names.slice(0, start)] : names) {
    if (tried >= SWEEP_LIMIT) {break;}
    if (!name.startsWith(prefix) || !name.endsWith(".service")) {continue;}
    const id = name.slice(prefix.length, -".service".length);
    if (!await sweepDue(host, id)) {continue;}
    tried += 1;
    if (tried === SWEEP_LIMIT) {await writePrivate(cursor, name).catch(ignoreError);}
    const held = await takeLock(host, id, 0).catch(() => null);
    if (held === null) {continue;}
    try {
      // A running oneshot is "activating", not "active"; only a clean inactive or failed read is safe.
      const shown = await quick("show", "-p", "ActiveState", "--value", name).catch(() => null);
      if (shown === null || shown.timedOut || shown.code !== 0 || !["inactive", "failed"].includes(shown.stdout.trim())) {continue;}
      if (existsSync(unitPath(host, id, "timer"))) {continue;}
      try {
        await rm(unitPath(host, id, "service"));
        removed += 1;
      } catch {
        // Missing or unremovable: still try the next file and reload for earlier removals.
      }
    } finally {
      await held.release();
    }
  }
  if (removed > 0) {await quick("daemon-reload").catch(() => null);}
};

const MIN_NODE = [22, 18] as const;
/** The runner is TypeScript run by node's type stripping; refuse a node that can't. */
const checkNode = async (host: Host) => {
  const shown = await host.exec([host.bins.node, "--version"], { timeoutMs: 10_000 });
  const version = /^v(?<major>\d+)\.(?<minor>\d+)/u.exec(shown.stdout.trim())?.groups;
  const major = Number(version?.major ?? 0);
  const minor = Number(version?.minor ?? 0);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    throw new RefusedError(`${host.bins.node} is ${shown.stdout.trim() || "missing"}; the runner needs node ${MIN_NODE.join(".")} or newer`, "install a newer system node, or point the runner at one");
  }
};

const installUnits = async (host: Host, def: Definition, cli: string) => {
  await checkNode(host);
  const env = nodePath.join(dirOf(host, def.id), "unit.env");
  // EnvironmentFile, not Environment=: values are checked against a safe charset instead of quoted.
  await writePrivate(env, envFile({ HOSTWATCH_ROOT: host.root, PATH: host.path, TMPDIR: host.tmpDir, ...(host.bins.scope === undefined ? {} : { HOSTWATCH_SCOPE: host.bins.scope }) }));
  await mkdir(host.unitDir, { recursive: true });
  await writeFile(unitPath(host, def.id, "service"), serviceUnit(def, { cli, envFile: env, node: host.bins.node }), { mode: 0o644 });
  await writeFile(unitPath(host, def.id, "timer"), timerUnit(def), { mode: 0o644 });
  const reload = await systemctl(host, "daemon-reload");
  return reload.code === 0 ? await systemctl(host, "enable", "--now", `${unitName(def.id)}.timer`) : reload;
};

// ---------- mail ----------

const replyNotice = (signer: string, owner: string) => signer === owner ? "" :
  `Automatic alarm from your own watch. No reply needed: a reply would go to ${signer}, not to you or the watch.\n\n`;

/** One `ratking send`. Every value goes as --flag=value so a leading "-" (a markdown list) is never read as a flag. */
export const sendArgv = (ratking: string, delivery: Delivery, mail: Mail, owner: string) => [
  ratking, "send", `--as=${delivery.signer}`, `--to=${delivery.to}`,
  ...delivery.cc.map((name) => `--cc=${name}`), ...(delivery.cc.length > 0 ? ["--cc-on-purpose"] : []),
  ...(delivery.quiet ? ["--quiet"] : []),
  `--summary=${mail.summary}`, `--body=${replyNotice(delivery.signer, owner)}${mail.body}`, "--json",
];

/**
 * A tick's write access. It stops once the lock is lost (the next tick may already own the state)
 * or shutdown starts (the check was killed by us, so its result means nothing).
 */
interface Tick {
  /** Aborts on lock loss or shutdown; checks and sends are killed with it. */
  readonly signal: AbortSignal;
  /** Throw if the tick must stop. */
  readonly stopIfAborted: () => void;
  /** Save a decision; refused once the tick is stopping. */
  readonly save: (state: State) => Promise<void>;
  /** Save a delivery that landed: a fact, kept during shutdown so it is never sent twice; refused only once the lock is lost. */
  readonly record: (state: State) => Promise<void>;
}

const stopped = (id: string, signal: AbortSignal) => new Error(`${id}: ${signal.reason instanceof Error ? signal.reason.message : "stopped"}`);

const tickOf = (host: Host, id: string, held: Held): Tick => {
  const signal = AbortSignal.any([held.lost, shutdown.signal]);
  const stopIfAborted = () => {
    if (signal.aborted) {throw stopped(id, signal);}
  };
  return {
    record: async (state) => {
      if (held.lost.aborted) {throw stopped(id, held.lost);}
      await saveState(host, id, state);
      if (held.lost.aborted) {throw stopped(id, held.lost);}
    },
    save: async (state) => {
      stopIfAborted();
      await saveState(host, id, state);
      stopIfAborted();
    },
    signal,
    stopIfAborted,
  };
};

/** cancel and refresh: change nothing once the lock is lost, shutdown starts or the caller aborts. */
const stopIfLost = (id: string, held: Held, caller?: AbortSignal) => {
  const signal = AbortSignal.any([held.lost, shutdown.signal, ...(caller === undefined ? [] : [caller])]);
  if (signal.aborted) {throw stopped(id, signal);}
};

const lookupArgv = (ratking: string, id: string, signer: string) => [ratking, "delivery", id, "--as", signer, "--json"];

interface Context { readonly host: Host; readonly def: Definition; readonly tick: Tick; replaced: boolean; lookups: number }

const lookup = async ({ host, tick }: Context, item: Awaiting, delivery: Delivery) => {
  if (item.id === null) {return "uncertain";}
  const result = await host.exec(lookupArgv(host.bins.ratking, item.id, delivery.signer), {
    env: cleanEnv(process.env), signal: tick.signal, timeoutMs: LOOKUP_SECONDS * 1000,
  }).catch(() => null);
  tick.stopIfAborted();
  if (result?.code !== 0 || result.timedOut) {return "unavailable";}
  return deliveryReceipt(result.stdout, item.id);
};

const lostAlarm = async ({ host, def, tick }: Context, state: State, item: Awaiting, why: string) => {
  const error = `${item.key} fired ${item.firedAt}: ${why}; delivery unconfirmed`;
  const next = item.mail.notice === undefined ? { ...state, deliveryLoss: error, lastSendError: error } : noticeLost(state, item);
  await tick.record(next);
  await log(host, def.id, { delivery: item.key, error, event: "deliveryLimit", id: item.id, notice: item.mail.notice });
  return next;
};

const sendFailed = (result: ExecResult) => result.code !== 0 || result.timedOut;

const recordFailure = async (ctx: Context, state: State, item: Awaiting, result: ExecResult) => {
  const { host, def, tick } = ctx;
  tick.stopIfAborted();
  if (item.ambiguous) {return await lostAlarm(ctx, state, item, "uncertain replacement failed");}
  const reason = result.timedOut ? "timed out" : `exit ${result.code ?? "by signal"}`;
  const error = `${reason}: ${(result.stderr || result.stdout).trim().split("\n").slice(-2).join(" ").slice(0, 300)}`.trim();
  const entry = { ...item, firstDropped: item.firstDropped ?? (!result.timedOut && result.code !== null), lastError: error };
  const next = { ...state, awaiting: [...(state.awaiting ?? []), entry] };
  await tick.save(next);
  await log(host, def.id, { delivery: item.key, error, event: item.attempts === 0 ? "sendFailed" : "replacementFailed", nextAttemptAt: item.nextAttemptAt });
  return next;
};

/** Persist the route skip and its receipt or retry in one rename before doing anything else. */
const recordSend = async (ctx: Context, state: State, item: Awaiting, result: ExecResult): Promise<State> => {
  if (sendFailed(result)) {return await recordFailure(ctx, state, item, result);}
  const { host, def, tick } = ctx;
  const receipt = sendReceipt(result.stdout);
  if (receipt === "admitted") {
    await tick.record(state);
    return state;
  }
  // An unreadable success may have landed. Allow only one uncertain replacement,
  // never a series of duplicates (even if that replacement itself queues).
  if (receipt === null && item.ambiguous) {return await lostAlarm(ctx, state, item, "unreadable resend receipt; resend limit reached");}
  const entry = receipt === null ? { ...item, ambiguous: true, attempts: 0, id: null, nextAttemptAt: 0 } : { ...item, ...receipt };
  const next = { ...state, awaiting: [...(state.awaiting ?? []), entry] };
  await tick.record(next);
  await log(host, def.id, { deliverBy: entry.deliverBy, delivery: entry.key, event: receipt === null ? "unreadableReceipt" : "queued", id: entry.id });
  return next;
};

const without = (state: State, item: Awaiting): State => ({ ...state, awaiting: state.awaiting?.filter((each) => each !== item) ?? [] });

const resend = async (ctx: Context, state: State, item: Awaiting, delivery: Delivery, dropped: boolean) => {
  const { host, def, tick } = ctx;
  const firstDropped = item.firstDropped ?? dropped;
  const note = firstDropped ? "the first copy was dropped" : "the first copy may also have arrived";
  const mail = { ...item.mail, body: `${item.mail.body}\nFirst fired ${item.firedAt}; ${note}.` };
  // Reserve before the external effect. An interruption costs one backoff
  // interval, not the alarm. Keep the original body to avoid stacking footers.
  const attempt = { ...item, attempts: item.attempts + 1, firstDropped, id: null, nextAttemptAt: host.now() + backoffMs(item.attempts) };
  const rest = without(state, item);
  const reserved = { ...rest, awaiting: [...(rest.awaiting ?? []), attempt] };
  await tick.save(reserved);
  tick.stopIfAborted();
  const result = await host.exec(sendArgv(host.bins.ratking, delivery, mail, def.owner), {
    env: cleanEnv(process.env), signal: tick.signal, timeoutMs: SEND_TIMEOUT_SECONDS * 1000,
  });
  const next = await recordSend(ctx, rest, attempt, result);
  if (!sendFailed(result)) {await log(host, def.id, { delivery: item.key, event: "sentAgain", previousId: item.id });}
  return next;
};

const deferRetry = async (ctx: Context, state: State, item: Awaiting, outcome: ReturnType<typeof deliveryReceipt>, replaced: boolean) => {
  // A confirmed failure can disappear from local history before the next attempt.
  let next = state;
  if (item.id !== null && (outcome === "failed" || outcome === "uncertain")) {
    const deferred = { ...item, firstDropped: item.firstDropped ?? outcome === "failed", id: null };
    next = { ...state, awaiting: state.awaiting?.map((each) => each === item ? deferred : each) ?? [] };
    await ctx.tick.save(next);
  }
  if (replaced) {await log(ctx.host, ctx.def.id, { delivery: item.key, event: "resendDeferred", id: item.id });}
  return next;
};

const reconcile = async (ctx: Context, start: State) => {
  let state = start;
  // Rotate only alarms, exactly as if there were no notices.
  const awaiting = alarms(start);
  const batch = awaiting.slice(0, MAX_LOOKUPS);
  if (awaiting.length > MAX_LOOKUPS) {
    const notices = start.awaiting?.filter((item) => item.mail.notice !== undefined) ?? [];
    state = { ...state, awaiting: [...awaiting.slice(MAX_LOOKUPS), ...batch, ...notices] };
    await ctx.tick.save(state);
  }
  // A failed handoff needs no lookup. Include a first retry even behind a full
  // batch, without jumping ahead of other replacements already due this tick.
  const first = awaiting.find((item) => item.lastError !== undefined && item.attempts === 0 && item.id === null && !item.ambiguous);
  if (first !== undefined && !batch.includes(first)) {batch.push(first);}
  return await reconcileBatch(ctx, state, batch);
};

const reconcileBatch = async (ctx: Context, start: State, batch: readonly Awaiting[]) => {
  const { host, def, tick } = ctx;
  let state = start;
  for (const item of batch) {
    tick.stopIfAborted();
    const delivery = deliveries(def, item.mail).find((each) => each.key === item.key);
    if (delivery === undefined) {
      state = await lostAlarm(ctx, without(state, item), item, "route no longer exists");
      continue;
    }
    if (item.id !== null) {ctx.lookups += 1;}
    const outcome = await lookup(ctx, item, delivery);
    const action = retryPlan(item, outcome, host.now(), ctx.replaced);
    if (action === "landed") {
      state = without(state, item);
      await tick.record(state);
      await log(host, def.id, { delivery: item.key, event: "landedLate", id: item.id });
      continue;
    }
    if (outcome === "unavailable") {await log(host, def.id, { event: "lookupUnavailable", id: item.id });}
    if (action === "wait") {continue;}
    if (action === "unconfirmed") {
      state = await lostAlarm(ctx, without(state, item), item, "uncertain resend limit reached");
    } else if (action === "giveUp") {
      const rest = without(state, item);
      // Other routes of this fire can age out on later ticks. Don't reset a newer fire.
      const reset = item.mail.notice === undefined && def.kind === "repeat" && (state.lastFireAt === null || Date.parse(state.lastFireAt) <= Date.parse(item.firedAt));
      state = await lostAlarm(ctx, reset ? { ...rest, lastOutcome: null } : rest, item, "gave up after 24 hours");
    } else if (action === "defer") {
      state = await deferRetry(ctx, state, item, outcome, ctx.replaced);
    } else {
      state = await resend(ctx, state, item, delivery, outcome === "failed");
      ctx.replaced = true;
    }
  }
  return state;
};

const handoff = async (ctx: Context, after: State, delivery: Delivery, mail: Mail, firedAt: string) => {
  const { host, def, tick } = ctx;
  tick.stopIfAborted();
  const result = await host.exec(sendArgv(host.bins.ratking, delivery, mail, def.owner), {
    env: cleanEnv(process.env), signal: tick.signal, timeoutMs: SEND_TIMEOUT_SECONDS * 1000,
  });
  // A completed once watch can send its quiet recovery, but cannot retain retries.
  if (after.status === "done") {return { ok: !sendFailed(result), state: after };}
  const state = await recordSend(ctx, after, {
    ambiguous: false, attempts: 0, deliverBy: firedAt, firedAt, id: null, key: delivery.key, mail, nextAttemptAt: 0,
  }, result);
  return { ok: !sendFailed(result), state };
};

// Only spend leftover lookups and the replacement after alarms, and never
// retry a stale warning before learning that the check has recovered.
const deliverNotice = async (ctx: Context, state: State, mail = state.pendingNotice) => {
  const { def, host, tick } = ctx;
  const notices = state.awaiting?.filter((item) => item.mail.notice !== undefined) ?? [];
  if (mail === undefined) {
    return await reconcileBatch(ctx, state, notices.slice(0, MAX_LOOKUPS - ctx.lookups));
  }
  // A newer transition supersedes any outstanding notice.
  const current = notices.length === 0 ? state : { ...state, awaiting: alarms(state) };
  if (current !== state) {
    await tick.save(current);
    await log(host, def.id, { event: "noticeDropped", reason: "superseded" });
  }
  if (!hasRoom(def, current, mail)) {return current;}
  const [delivery] = deliveries(def, mail);
  if (delivery === undefined) {return current;}
  const at = new Date(host.now()).toISOString();
  const sent = await handoff(ctx, noticeHandedOff(current, at), delivery, mail, at);
  return sent.state;
};

const queueAlarm = async ({ host, def }: Context, state: State, mail: Mail) => {
  const room = reserve(def, state, mail);
  if (room !== state) {await log(host, def.id, { event: "noticeDropped", reason: "alarm needs slot" });}
  return queue(room, mail, host.now());
};

/** A failed route joins awaiting just like a queued send. Keep handing off the others. */
const deliverPending = async (ctx: Context, start: State, includeNotice: boolean) => {
  const { host, def, tick } = ctx;
  let state = start;
  let ok = true;
  for (const delivery of start.pending === null ? [] : remaining(def, start.pending)) {
    if (state.pending === null) {break;}
    const { mail, firedAt = new Date(host.now()).toISOString() } = state.pending;
    const sent = await handoff(ctx, delivered(state, delivery.key), delivery, mail, firedAt);
    ({ state } = sent);
    if (!sent.ok) {ok = false;}
  }
  const notice = state.pendingNotice;
  state = settle(def, state, host.now());
  await tick.save(state);
  if (includeNotice && start.pending?.mail.kind === "fire") {state = await deliverNotice(ctx, state, notice);}
  return { ok, state };
};

// ---------- arm ----------

const comparable = (def: Definition) => ({ ...def, createdAt: "", expiresAt: def.expiresAt === undefined ? "" : "set" });

export interface Armed { readonly definition: Definition; readonly created: boolean; readonly runner: string; readonly localNote?: string | undefined }

export const arm = async (host: Host, request: ArmRequest, caller: Caller): Promise<Armed> => {
  authorize(caller, request.owner, "arm a watch");
  authorizeCc(caller, request.cc);
  const def = define(request, host.now(), randomId(randomBytes(8)), host);
  const localNote = request.host !== undefined && def.host === undefined
    ? "The host is this machine. The check runs locally without ssh." : undefined;
  checkArgv(def, host.bins);
  const dir = dirOf(host, def.id);
  const existing = await loadDefinition(host, def.id);
  if (existing !== null) {
    const state = await loadState(host, def.id);
    if (state?.status === "active" && JSON.stringify(comparable(existing)) === JSON.stringify(comparable(def))) {
      return { created: false, definition: existing, localNote, runner: "" };
    }
    throw new RefusedError(`id ${def.id} already names a ${state?.status ?? "broken"} watch with a different definition`, "pick another id, or omit id for a fresh one");
  }
  const cli = await installRunner(host);
  await mkdir(host.root, { mode: 0o700, recursive: true });
  await mkdir(dir, { mode: 0o700 });
  let installingUnits = false;
  try {
    await chmod(dir, 0o700);
    await mkdir(nodePath.join(dir, "condition"), { mode: 0o700 });
    await mkdir(host.tmpDir, { mode: 0o700, recursive: true });
    await writePrivate(nodePath.join(dir, "definition.json"), `${JSON.stringify(def, null, 2)}\n`);
    await saveState(host, def.id, initialState);
    installingUnits = true;
    const enable = await installUnits(host, def, cli);
    if (enable.code !== 0) {
      throw new RefusedError(`systemd refused the timer: ${enable.stderr.trim().slice(0, 300)}`, "check `systemctl --user status`, then arm again");
    }
    // The first "now" check is a direct start, not a timer trigger.
    if (def.first === "now" && def.onCalendar === undefined) {await systemctl(host, "start", "--no-block", `${unitName(def.id)}.service`);}
    await log(host, def.id, { event: "armed", runner: cli });
  } catch (error) {
    // Cleanup failures must not hide the original arm error or skip folder removal.
    if (installingUnits) {await removeUnits(host, def.id).catch(() => null);}
    await rm(dir, { force: true, recursive: true }).catch(() => null);
    throw error;
  }
  // Housekeeping after the arm's own work is done; bounded, and it can never fail the arm.
  await sweepOrphanServices(host).catch(() => null);
  return { created: true, definition: def, localNote, runner: cli };
};

// ---------- run one tick ----------

const runCheck = async (host: Host, def: Definition, signal: AbortSignal): Promise<CheckResult | null> => {
  const argv = checkArgv(def, host.bins);
  if (argv.length === 0) {return null;}
  // A missing cwd fails the check rather than running it somewhere else.
  if (def.cwd !== undefined && !existsSync(def.cwd)) {return { exitCode: 127, output: `host-watch: cwd ${def.cwd} does not exist`, timedOut: false };}
  // Only arm creates this folder. A refresh must leave old cursors where they are.
  const dir = dirOf(host, def.id);
  const folder = nodePath.join(dir, "condition");
  const stateDir = lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === true ? folder : dir;
  const result = await host.exec(argv, {
    cwd: def.cwd ?? homedir(),
    env: cleanEnv(process.env, { HOSTWATCH_ID: def.id, HOSTWATCH_STATE_DIR: stateDir, TMPDIR: host.tmpDir }),
    signal,
    timeoutMs: def.checkTimeoutSeconds * 1000,
  });
  return { exitCode: result.code, output: [result.stdout, result.stderr].filter((part) => part.trim() !== "").join("\n"), timedOut: result.timedOut };
};

export type TickOutcome = "awaiting" | "missing" | "busy" | "stopped" | "expired" | "checked" | "fired" | "sendFailed";

const finished = (state: State): TickOutcome => (state.status === "expired" ? "expired" : "fired");

/** The tick's loop, under the lock. Pending mail always goes first; a tick that delivered mail does not also check. */
const tickLoop = async (host: Host, def: Definition, tick: Tick): Promise<TickOutcome> => {
  let state = (await loadState(host, def.id)) ?? initialState;
  const ctx = { def, host, lookups: 0, replaced: false, tick };
  if (state.status === "active") {state = await reconcile(ctx, state);}
  let deliveredThisTick = false;
  for (let step = 0; step < 6; step += 1) {
    tick.stopIfAborted();
    const next = plan(def, state, host.now(), shortHostname(host));
    if (next.kind === "wait") {return "awaiting";}
    if (next.kind === "stop") {tick.stopIfAborted(); await removeUnits(host, def.id, { fromOwnTick: true }); return deliveredThisTick ? finished(state) : "stopped";}
    if (next.kind === "deliver") {
      const done = await deliverPending(ctx, state, !deliveredThisTick);
      ({ state } = done);
      if (!done.ok) {return "sendFailed";}
      if (state.pending !== null) {return "awaiting";}
      deliveredThisTick = true;
      await log(host, def.id, { event: state.status === "expired" ? "expired" : "fired" });
      continue;
    }
    if (next.kind === "expire") {
      if (!hasRoom(def, state, next.mail)) {return "awaiting";}
      state = await queueAlarm(ctx, state, next.mail);
      await tick.save(state);
      continue;
    }
    if (deliveredThisTick) {return "fired";}
    const result = await runCheck(host, def, tick.signal);
    // A check killed by our own shutdown or a lost lock is not an outcome.
    tick.stopIfAborted();
    const decided = decide(def, state, result, shortHostname(host), host.now());
    if (decided.mail !== null && !hasRoom(def, decided.state, decided.mail)) {
      const error = "awaiting limit reached; fire deferred until a matching check has room";
      await tick.save({ ...decided.state, lastSendError: error });
      await log(host, def.id, { error, event: "fireDeferred" });
      return "checked";
    }
    state = decided.mail === null ? decided.state : await queueAlarm(ctx, decided.state, decided.mail);
    await tick.save(state);
    if (decided.mail === null) {
      await log(host, def.id, { checkFailure: state.checkFailure, event: "checked", mailed: false, ...(result === null ? {} : { exitCode: result.exitCode, timedOut: result.timedOut }) });
      await deliverNotice(ctx, state);
      return "checked";
    }
  }
  return "checked";
};

/**
 * One tick, under the watch's lock. Losing the lock (its holder died) kills the running check or
 * send and fails the run before it writes anything more. When a watch ends its units are removed.
 */
export const run = async (host: Host, id: string): Promise<TickOutcome> => {
  const def = await loadDefinition(host, id);
  if (def === null) {return "missing";}
  const held = await takeLock(host, id, 0);
  if (held === null) {await log(host, id, { event: "busy" }); return "busy";}
  try {
    return await tickLoop(host, def, tickOf(host, id, held));
  } finally {
    await held.release();
  }
};

// ---------- cancel, refresh, list, status ----------

/** Wait for the watch's lock unless signal aborts first; an abort means nothing was changed. */
const lockForChange = async (host: Host, def: Definition, what: string, signal?: AbortSignal) => {
  const held = await takeLock(host, def.id, startBudgetSeconds(def) + 30, signal).catch((error: unknown) => {
    if (signal?.aborted === true) {throw new RefusedError(`${what} ${def.id} was aborted while waiting for a tick; nothing changed`, `call ${what} again`);}
    throw error;
  });
  if (held === null) {throw new RefusedError(`${def.id} is still running a tick`, `retry ${what} in a few minutes`);}
  if (signal?.aborted === true) {
    await held.release();
    throw new RefusedError(`${what} ${def.id} was aborted; nothing changed`, `call ${what} again`);
  }
  return held;
};

const loadOwned = async (host: Host, id: string, caller: Caller, what: string) => {
  const def = await loadDefinition(host, id);
  if (def === null) {throw new RefusedError(`no host watch ${id}`, "call host_watch list for ids");}
  authorize(caller, def.owner, what);
  return def;
};

/** Cancel under the watch's lock, so a tick in flight finishes first and cannot write over it. */
export const cancel = async (host: Host, id: string, caller: Caller, signal?: AbortSignal) => {
  const def = await loadOwned(host, id, caller, "cancel a watch");
  const held = await lockForChange(host, def, "cancel", signal);
  try {
    const state = (await loadState(host, id)) ?? initialState;
    const next: State = state.status === "active" ? endNotices({ ...state, awaiting: [], endedAt: new Date(host.now()).toISOString(), status: "cancelled" }) : state;
    stopIfLost(id, held, signal);
    await saveState(host, id, next);
    await removeUnits(host, id);
    await log(host, id, { event: "cancelled", was: state.status });
    return { definition: def, state: next };
  } finally {
    await held.release();
  }
};

/** Rewrite an active watch's units onto the current runner. State, cursor and dedupe survive. */
export const refresh = async (host: Host, id: string, caller: Caller, signal?: AbortSignal) => {
  const def = await loadOwned(host, id, caller, "refresh a watch");
  const held = await lockForChange(host, def, "refresh", signal);
  try {
    const state = (await loadState(host, id)) ?? initialState;
    if (state.status !== "active") {throw new RefusedError(`${id} is ${state.status}, not active`, "arm a new watch instead");}
    const cli = await installRunner(host);
    stopIfLost(id, held, signal);
    const enable = await installUnits(host, def, cli);
    if (enable.code !== 0) {throw new RefusedError(`systemd refused the timer: ${enable.stderr.trim().slice(0, 300)}`, "check `systemctl --user status`, then refresh again");}
    await log(host, id, { event: "refreshed", runner: cli });
    return { definition: def, runner: cli, state };
  } finally {
    await held.release();
  }
};

export interface Entry { readonly definition: Definition; readonly state: State }
/** What a caller sees of someone else's watch: never its condition, message or pending mail. */
export interface Brief { readonly id: string; readonly owner: string; readonly label: string; readonly next: string | null }
export interface Listing { readonly watches: readonly Entry[]; readonly others: readonly Brief[] }

const present = (value: string | undefined) => value !== undefined && value !== "" && value !== "n/a";

export const timerInfo = async (host: Host, id: string) => {
  const shown = await systemctl(host, "show", `${unitName(id)}.timer`, "-p", "ActiveState", "-p", "NextElapseUSecRealtime", "-p", "LastTriggerUSec", "-p", "TimersCalendar");
  return Object.fromEntries(shown.stdout.trim().split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
};

const brief = async (host: Host, { definition: def, state }: Entry): Promise<Brief> => {
  const timer = state.status === "active" ? await timerInfo(host, def.id) : {};
  return { id: def.id, label: def.label, next: present(timer.NextElapseUSecRealtime) ? timer.NextElapseUSecRealtime ?? null : null, owner: def.owner };
};

const allEntries = async (host: Host): Promise<readonly Entry[]> => {
  let ids: string[] = [];
  try {
    const found = await readdir(host.root);
    ids = found.toSorted();
  } catch {
    return [];
  }
  const out: Entry[] = [];
  for (const id of ids) {
    const definition = await loadDefinition(host, id).catch(() => null);
    if (definition === null) {continue;}
    out.push({ definition, state: (await loadState(host, id).catch(() => null)) ?? initialState });
  }
  return out;
};

/** The caller's own watches in full (every watch for an operator or a privileged desk); others as briefs. */
export const list = async (host: Host, caller: Caller, owner?: string): Promise<Listing> => {
  const all = await allEntries(host);
  const entries = all.filter((entry) => owner === undefined || entry.definition.owner === owner);
  const watches = entries.filter((entry) => may(caller, entry.definition.owner));
  const others = await Promise.all(entries.filter((entry) => !may(caller, entry.definition.owner)).map(async (entry) => await brief(host, entry)));
  return { others, watches };
};

export const status = async (host: Host, id: string, caller: Caller) => {
  const definition = await loadOwned(host, id, caller, "read the status of a watch");
  return { definition, log: await readLog(host, id, 10), state: (await loadState(host, id)) ?? initialState, timer: await timerInfo(host, id) };
};

// ---------- text ----------

const schedule = (def: Definition) => def.onCalendar === undefined ? `every ${def.intervalSeconds ?? "?"}s` : `at ${def.onCalendar}`;
const quietLabel = (def: Definition) => def.quiet ? " · quiet: doesn't wake the recipient" : "";
export const showArmDelivery = ({ definition: def, localNote }: Armed) => {
  const warn = def.quiet && (def.fire === "failure" || def.to.includes(def.owner));
  return quietLabel(def) + (localNote === undefined ? "" : `\n${localNote}`) + (warn ? "\nWarning: mail waits until the recipient's next turn; drop quiet if the desk has to act." : "");
};
export const showEntry = ({ definition: def, state }: Entry) =>
  `${def.id} · ${state.status} · ${def.kind}/${def.fire} · ${schedule(def)} · ${def.label} · owner ${def.owner}${def.to.includes(def.owner) ? ` (self-mail signed by ${def.relay})` : ""} · to: ${def.to.join(", ")}${quietLabel(def)}${def.cc.length > 0 ? ` · cc: ${def.cc.join(", ")}` : ""}${def.host === undefined ? "" : ` · on ${def.host}`} · fired ${state.fires}${state.status !== "active" || state.checkFailure === undefined ? "" : ` · check failing since ${state.checkFailure.since}, ${state.checkFailure.count} in a row`}${def.expiresAt === undefined ? "" : ` · expires ${def.expiresAt}`}`;
export const showBrief = (each: Brief) => `${each.id} · owner ${each.owner} · ${each.label}${each.next === null ? "" : ` · next ${each.next}`}`;
export const showListing = ({ watches, others }: Listing) => [
  ...watches.map(showEntry),
  ...(others.length === 0 ? [] : ["Other desks' watches (id, owner, label and next run only):", ...others.map(showBrief)]),
].join("\n");

const awaitingLine = (item: Awaiting) => {
  if (item.id !== null) {return `${item.id} due by ${item.deliverBy}`;}
  if (item.ambiguous) {return "unreadable receipt, one uncertain replacement at most";}
  const retry = item.nextAttemptAt === 0 ? "retry deferred to next tick" : `retry no earlier than ${new Date(item.nextAttemptAt).toISOString()}`;
  return item.lastError === undefined ? retry : `${item.mail.notice === undefined ? "alarm" : "notice"} stuck since ${item.firedAt} · last error: ${item.lastError} · ${retry}`;
};

export const showStatus = (shown: Awaited<ReturnType<typeof status>>) => [
  showEntry(shown),
  `Condition: ${shown.definition.condition ?? "none (plain cadence)"}`,
  `Ticks: ${shown.state.ticks} · last check: ${shown.state.lastCheck === null ? "none yet" : `${shown.state.lastCheck.at} exit ${shown.state.lastCheck.exitCode ?? "signal"}${shown.state.lastCheck.timedOut ? " (timed out)" : ""} ${shown.state.lastCheck.matched ? "matched" : "no match"}`}`,
  `Last fire: ${shown.state.lastFireAt ?? "never"}${shown.state.pending === null ? "" : ` · a mail is pending (${shown.state.pending.delivered.length} handed off)`}${shown.state.lastSendError === null ? "" : ` · last send error: ${shown.state.lastSendError}`}`,
  ...(shown.state.pendingNotice === undefined ? [] : [`Check: ${shown.state.pendingNotice.notice} notice pending`]),
  ...(shown.state.awaiting ?? []).map((item) => `Awaiting delivery: ${item.key} ${item.mail.notice === undefined ? "fired" : `${item.mail.notice} notice from`} ${item.firedAt} · ${awaitingLine(item)}`),
  `Timer: ${shown.timer.ActiveState ?? "unknown"} · next ${present(shown.timer.NextElapseUSecRealtime) ? shown.timer.NextElapseUSecRealtime : "none"} · last ${present(shown.timer.LastTriggerUSec) ? shown.timer.LastTriggerUSec : "never"}`,
  "Log:",
  ...shown.log,
].join("\n");

// ---------- live host ----------

const which = (name: string, fallbacks: readonly string[], env: NodeJS.ProcessEnv) => {
  for (const dir of [...(env.PATH ?? "").split(":"), ...fallbacks]) {
    const candidate = nodePath.join(dir, name);
    if (dir !== "" && existsSync(candidate)) {return candidate;}
  }
  return name;
};

/**
 * The real host. Units run /usr/bin/node (the system package, a stable path), else the mise shim,
 * which resolves the version at run time, and only on a host with neither, the node running this
 * process. Never a versioned mise install path that a prune breaks, unless that is all there is.
 * HOSTWATCH_* overrides exist for tests that drive the CLI end to end.
 */
export const liveHost = (env: NodeJS.ProcessEnv = process.env): Host => {
  const home = homedir();
  const shims = nodePath.join(home, ".local", "share", "mise", "shims");
  // A stable path first; the node running this process only when the host has neither.
  const node = env.HOSTWATCH_NODE ?? ["/usr/bin/node", nodePath.join(shims, "node")].find((candidate) => existsSync(candidate)) ?? process.execPath;
  return {
    bins: {
      node,
      ratking: env.HOSTWATCH_RATKING ?? which("ratking", [nodePath.join(home, ".local", "bin")], env),
      // A host's fencing wrapper for heavy checks, if it has one: `<scope> --name hostwatch -- <command>`.
      scope: env.HOSTWATCH_SCOPE === undefined || env.HOSTWATCH_SCOPE === "" ? undefined : env.HOSTWATCH_SCOPE,
      shell: "/bin/bash",
      ssh: which("ssh", ["/usr/bin"], env),
      systemctl: env.HOSTWATCH_SYSTEMCTL ?? which("systemctl", ["/usr/bin"], env),
    },
    exec: execLive,
    hostname: hostname(),
    installBase: env.HOSTWATCH_INSTALL_BASE ?? nodePath.join(home, ".local", "share", "host-watch"),
    lock: flockLock(env.HOSTWATCH_FLOCK ?? which("flock", ["/usr/bin"], env)),
    now: Date.now,
    path: [shims, nodePath.join(home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    root: env.HOSTWATCH_ROOT ?? nodePath.join(home, ".local", "state", "host-watch"),
    sourceDir: import.meta.dirname,
    tmpDir: nodePath.join(home, ".cache", "host-watch", "tmp"),
    unitDir: env.HOSTWATCH_UNIT_DIR ?? nodePath.join(env.XDG_CONFIG_HOME ?? nodePath.join(home, ".config"), "systemd", "user"),
    username: userInfo().username,
  };
};

// ---------- CLI ----------

const readStdin = async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {if (Buffer.isBuffer(chunk)) {chunks.push(chunk);}}
  return Buffer.concat(chunks).toString("utf-8");
};

type Print = (data: unknown, text: string) => void;

const flagValue = (args: readonly string[], name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const badRequest = (detail = "") => new RefusedError(`arm needs --request '<json>' or a piped JSON request${detail}`, "run host-watch help for an example");

const parseArmInput = (raw: string): unknown => {
  if (raw.trim() === "") {throw badRequest();}
  try {
    return JSON.parse(raw);
  } catch (error) {
    // V8's unexpected-token errors quote the input. Keep only the diagnosis in that case.
    const message = error instanceof SyntaxError ? error.message : "";
    if (message.startsWith("Unexpected token")) {throw badRequest(": Unexpected token in JSON");}
    if (message === "Unexpected end of JSON input" || /^[^"\n]+ at position \d+(?: \(line \d+ column \d+\))?$/u.test(message)) {
      throw badRequest(`: ${message}`);
    }
    throw badRequest(": Invalid JSON");
  }
};

const armCommand = async (host: Host, args: readonly string[], env: NodeJS.ProcessEnv, print: Print) => {
  const caller = callerOf(env);
  const request = flagValue(args, "--request");
  if (request === undefined && (args.includes("--request") || process.stdin.isTTY)) {throw badRequest();}
  const parsed = parseArmInput(request ?? await readStdin());
  const armed = await arm(host, armRequestFrom(parsed), caller);
  print(armed, `${armed.created ? "Armed" : "Already armed"} ${armed.definition.id} · ${armed.definition.label}${showArmDelivery(armed)}`);
};

const runCommand = async (host: Host, id: string, print: Print) => {
  try {
    const outcome = await run(host, id);
    print({ outcome }, `host-watch ${id}: ${outcome}`);
  } catch (error) {
    // A failed oneshot muddles the timer's record; log and exit 0 so the next tick still comes.
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`host-watch ${id}: tick failed: ${message}\n`);
    await log(host, id, { error: message, event: "tickFailed" }).catch(() => null);
  }
};

const idCommand = async (host: Host, command: string, id: string, env: NodeJS.ProcessEnv, print: Print) => {
  if (command === "status") {
    const shown = await status(host, id, callerOf(env));
    print(shown, showStatus(shown));
    return true;
  }
  if (command === "refresh") {
    const done = await refresh(host, id, callerOf(env));
    print(done, `${id} · refreshed onto ${done.runner}`);
    return true;
  }
  if (command === "cancel") {
    const done = await cancel(host, id, callerOf(env));
    print(done, `${id} · ${done.state.status}`);
    return true;
  }
  if (command === "run") {
    // What the timer calls. It needs no caller: it runs one tick of an existing watch, early at worst.
    await runCommand(host, id, print);
    return true;
  }
  return false;
};

export const main = async (argv: readonly string[], env: NodeJS.ProcessEnv = process.env) => {
  if (argv[0] === "help" || argv[0] === "--help") {
    process.stdout.write(usage);
    return 0;
  }
  const host = liveHost(env);
  const json = argv.includes("--json");
  const args = argv.filter((arg) => arg !== "--json");
  const [command = "", id] = args;
  const print: Print = (data, text) => {process.stdout.write(`${json ? JSON.stringify(data, null, 2) : text}\n`);};
  if (command === "arm") {
    await armCommand(host, args, env, print);
    return 0;
  }
  if (command === "list") {
    const listing = await list(host, callerOf(env), flagValue(args, "--owner"));
    print(listing, listing.watches.length + listing.others.length === 0 ? "No host watches." : showListing(listing));
    return 0;
  }
  if (id !== undefined && await idCommand(host, command, id, env, print)) {return 0;}
  process.stderr.write(usage);
  return 64;
};

const invoked = process.argv[1] !== undefined && nodePath.resolve(process.argv[1]) === import.meta.filename;
if (invoked) {
  handleSignals();
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const fix = error instanceof RefusedError ? `\nFix: ${error.fix}` : "";
    process.stderr.write(`host-watch: ${error instanceof Error ? error.message : String(error)}${fix}\n`);
    process.exitCode = error instanceof RefusedError ? 65 : 1;
  }
}

