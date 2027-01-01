import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import nodePath from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { arm, callerOf, cancel, cleanEnv, execLive, flockLock, list, loadState, refresh, run, sendArgv, showListing, showStatus, status } from "../host-watch/cli.ts";
import type { Caller, Exec, ExecResult, Host, Lock } from "../host-watch/cli.ts";
import {
  FIRE_SLOTS, MAX_LOOKUPS, NotAllowedError, RefusedError, armRequestFrom, backoffMs, checkArgv, decide, define, deliveries, envFile, evidence, expiryMail, initialState, intervalCalendar, isDefinition, isState,
  looksLikeCredential, queue, roundInterval, serviceUnit, settle, timerUnit,
} from "../host-watch/core.ts";
import type { ArmRequest, Definition, Mail } from "../host-watch/core.ts";
import { makeHostWatchTool, requestFromUntil } from "../extensions/pi/host-watch-tool.ts";
import { makeUntilReader } from "../extensions/pi/watch-until.ts";
import type { MovableUntil, UntilContext, UntilPort } from "../extensions/pi/watch-until.ts";

/** Credential-shaped fixtures are joined at run time, so no credential-looking string sits in the source. */
const frag = (...parts: readonly string[]) => parts.join("");
const T0 = Date.parse("2026-12-06T15:39:09.000Z");
const base: ArmRequest = { intervalSeconds: 120, message: "Run your sweep.", owner: "switchboard/ea", summary: "Sweep due" };
const def = (extra: Partial<ArmRequest> = {}) => define({ ...base, ...extra }, T0, "hw-test01");
const ok = (stdout = ""): ExecResult => ({ code: 0, stderr: "", stdout, timedOut: false });
const fail = (code: number, stdout = ""): ExecResult => ({ code, stderr: "", stdout, timedOut: false });

const admitted = ok(JSON.stringify({ command: "send", delivered: { id: "landed", recipients: [base.owner], seq: 5, to: base.owner }, ok: true }));
const outboxSend = (id = "first", now = T0) => ok(JSON.stringify({
  command: "send", ok: true, queued: { deliverBy: new Date(now + 60_000).toISOString(), id, outbox: 1, to: base.owner },
}));
const lookupResult = (state: string, id = "first", code?: string) => ok(JSON.stringify({ code, id, state }));

const dirs: string[] = [];
afterEach(async () => {await Promise.all(dirs.splice(0).map(async (dir) => {await rm(dir, { force: true, recursive: true });}));});
const tempDir = async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "host-watch-test-"));
  dirs.push(dir);
  return dir;
};

const OP: Caller = { kind: "operator" };
const desk = (name: string): Caller => ({ kind: "desk", name });

/** An in-memory lock with the same contract as flockLock. */
const memoryLock = (): Lock & { readonly held: Set<string> } => {
  const held = new Set<string>();
  const lock = async (file: string) => {
    await Promise.resolve();
    if (held.has(file)) {return null;}
    held.add(file);
    return { lost: new AbortController().signal, release: async () => {await Promise.resolve(); held.delete(file);} };
  };
  return Object.assign(lock, { held });
};

interface Fake {
  readonly host: Host;
  readonly calls: (readonly string[])[];
  readonly checks: ExecResult[];
  readonly sends: (ExecResult | Error)[];
  readonly clock: { now: number };
}

const fake = async (lock: Lock = memoryLock()): Promise<Fake> => {
  const dir = await tempDir();
  const calls: (readonly string[])[] = [];
  const checks: ExecResult[] = [];
  const sends: (ExecResult | Error)[] = [];
  const clock = { now: T0 };
  const exec: Exec = async (argv) => {
    await Promise.resolve();
    calls.push(argv);
    const [command] = argv;
    if (command === "ratking") {
      const next = sends.shift() ?? admitted;
      if (next instanceof Error) {throw next;}
      return next;
    }
    if (command === "bash" || command === "ssh" || command === "scope") {return checks.shift() ?? ok();}
    if (command === "/usr/bin/node") {return ok("v26.12.0");}
    return ok();
  };
  const host: Host = {
    bins: { node: "/usr/bin/node", ratking: "ratking", scope: "scope", shell: "bash", ssh: "ssh", systemctl: "systemctl" },
    exec, hostname: "worker-host", installBase: nodePath.join(dir, "share"), lock,
    now: () => clock.now, path: "/usr/bin:/bin",
    root: nodePath.join(dir, "state"), sourceDir: nodePath.resolve("host-watch"), tmpDir: nodePath.join(dir, "tmp"), unitDir: nodePath.join(dir, "units"), username: "u",
  };
  return { calls, checks, clock, host, sends };
};
const modeOf = async (path: string) => {
  const info = await stat(path);
  return info.mode % 0o1000;
};
const sendsIn = (f: Fake) => f.calls.filter(([command, verb]) => command === "ratking" && verb === "send");
const checksIn = (f: Fake) => f.calls.filter(([command]) => command === "bash");
const flag = (argv: readonly string[], name: string) => argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const flags = (argv: readonly string[], name: string) => argv.filter((arg) => arg.startsWith(`${name}=`)).map((arg) => arg.slice(name.length + 1));
const route = (argv: readonly string[]) => `${flag(argv, "--as") ?? "?"}>${flag(argv, "--to") ?? "?"}`;
const exists = async (path: string) => await stat(path).then(() => true, () => false);
/** flock(1) wherever this host keeps it; CI runners and Sloat both have it, but not always at one path. */
const FLOCK = ["/usr/bin/flock", "/bin/flock"].find((candidate) => existsSync(candidate)) ?? "flock";
/** Positive pids from pgrep output; empty output gives none. */
const pidsIn = (stdout: string) => stdout.split("\n").map((line) => Number(line.trim())).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
/** Alive and not a zombie. */
const alive = async (pid: number) => {
  const procStat = await readFile(`/proc/${pid}/stat`, "utf-8").catch(() => "");
  return procStat !== "" && !/^\d+ \(.*\) Z /u.test(procStat);
};

/** Run decide/queue/settle as if every delivery landed. */
const tick = (made: Definition, results: readonly (ExecResult | null)[]) => {
  let state = initialState;
  const mailed: boolean[] = [];
  for (const result of results) {
    const decided = decide(made, state, result === null ? null : { exitCode: result.code, output: result.stdout, timedOut: result.timedOut }, "worker-host", T0);
    ({ state } = decided);
    if (decided.mail !== null) {
      const queued = queue(state, decided.mail);
      state = settle(made, { ...queued, pending: { delivered: deliveries(made, decided.mail).map((each) => each.key), mail: decided.mail } }, T0);
    }
    mailed.push(decided.mail !== null);
  }
  return { mailed, state };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const serviceName = (id: string) => `hostwatch-${id}.service`;
const leftovers = (host: Host, ids: readonly string[]) => ids.filter((id) => existsSync(nodePath.join(host.unitDir, serviceName(id))));
const finish = async (host: Host, ids: readonly string[]) => {
  await mkdir(host.unitDir, { recursive: true });
  const state = { ...initialState, endedAt: new Date(host.now()).toISOString(), status: "done" };
  await Promise.all(ids.map(async (id) => {
    await mkdir(nodePath.join(host.root, id), { recursive: true });
    await writeFile(nodePath.join(host.root, id, "state.json"), JSON.stringify(state));
    await writeFile(nodePath.join(host.unitDir, serviceName(id)), "");
  }));
};

const sweepSetup = async (reply: () => ExecResult | Promise<ExecResult>, { aged = true, lock = memoryLock() }: { readonly aged?: boolean; readonly lock?: ReturnType<typeof memoryLock> } = {}) => {
  const f = await fake(lock);
  const host: Host = { ...f.host, exec: async (argv, options) => (argv.includes("ActiveState") ? await reply() : await f.host.exec(argv, options)) };
  await arm(host, { ...base, condition: "c", id: "hw-sweep1", kind: "once" }, OP);
  expect(await run(host, "hw-sweep1")).toBe("fired");
  if (aged) {f.clock.now += DAY_MS + 60_000;}
  return { f, host, lock, service: nodePath.join(f.host.unitDir, "hostwatch-hw-sweep1.service") };
};


describe("define", () => {
  it("defaults to a repeat, success-fired, deduped watch that mails its owner through the fixed relay", () => {
    expect(def({ condition: "true" })).toMatchObject({ checkTimeoutSeconds: 60, dedupe: true, fire: "success", first: "now", kind: "repeat", relay: "peons/desk", to: ["switchboard/ea"] });
    expect(def({ owner: "peons/desk" }).relay).toBe("peons/hostwatch");
    expect(def()).toMatchObject({ first: "afterInterval" });
  });

  it("refuses what systemd or Rat King would choke on, with a fix", () => {
    expect(() => def({ intervalSeconds: 30 })).toThrow(RefusedError);
    expect(() => def({ intervalSeconds: 90 })).toThrow(/repeat evenly/u);
    for (const [asked, nearest] of [[90, "use 60 or 120,"], [5000, "use 3600 or 7200,"], [100_000, "use 86400,"]] as const) {
      let fix = "";
      try {def({ intervalSeconds: asked });} catch (error) {fix = error instanceof RefusedError ? error.fix : "";}
      expect(fix, `${asked}`).toContain(nearest);
    }
    expect(() => def({ intervalSeconds: undefined })).toThrow(/exactly one of intervalSeconds or onCalendar/u);
    expect(() => def({ onCalendar: "Mon *-*-* 08:00" })).toThrow(/exactly one/u);
    expect(() => def({ to: ["joel-phone"] })).toThrow(/phone/u);
    expect(() => def({ condition: "true", host: "-oProxyCommand=evil" })).toThrow(/ssh destination/u);
    expect(() => def({ host: "build-host" })).toThrow(/without a condition/u);
    expect(() => def({ condition: "true", cwd: "/x", host: "build-host" })).toThrow(/remote/u);
    expect(() => def({ cc: Array.from({ length: 9 }, (_, index) => `desk/n${index}`) })).toThrow(/cc/u);
    expect(() => def({ id: "Bad Id" })).toThrow(/id/u);
  });

  it("never lets a request choose its relay", () => {
    expect(() => armRequestFrom({ ...base, relay: "switchboard" })).toThrow(/relay/u);
    expect(() => armRequestFrom({ ...base, intervalSeconds: "60" })).toThrow(/intervalSeconds must be a number/u);
    expect(armRequestFrom({ ...base, to: ["switchboard"] })).toMatchObject({ owner: "switchboard/ea", to: ["switchboard"] });
  });
});

describe("credential scan", () => {
  it("catches prefixed env vars, Basic auth, URL credentials and PGP keys", () => {
    for (const secret of [
      frag("STRIPE_SECRET=", "abcdefgh12345678"), frag("GITHUB_TOKEN=", "1234567890abcdef"), frag("DB_PASSWORD=", "supersecretpassword"), frag("MY_API_KEY=", "1234567890abcdef"),
      frag("export AWS_SECRET_ACCESS_KEY=", "abcdefghijklmnop"), frag("Authorization: Bas", "ic dXNlcjpwYXNzMTIzNDU="), frag("https://user:", "supersecret@example.com/api"),
      frag("-----BEGIN ", "PGP PRIVATE KEY BLOCK-----"), frag("-----BEGIN ", "OPENSSH PRIVATE KEY-----"), frag("gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"),
      frag("Authorization: Bea", "rer abcdefghijklmnopqrstuvwxyz012345"), frag("xo", "xb-1234567890-abcdef"), frag("password: ", "hunter2hunter2"),
      frag("authorization: bas", "ic dXNlcjpwYXNzMTIzNDU="), frag("curl -u admin:", "supersecret https://example.com"), frag("curl --user=admin:", "hunter2 https://x"),
      frag("DB_PASSWORD=", "$uperSecret123"), frag("PASSWORD=", "$2b$10$abcdefghijklmnopqrstuv"),
      frag("curl -uadmin:", "supersecret https://example.com"), frag("curl -u :", "supersecret123 https://api.example.com"), frag("https://:", "supersecret123@api.example.com/v1"),
      frag("Bas", "ic dXNlcjpwYXNz"),
    ]) {
      expect(looksLikeCredential(secret), secret).toBe(true);
    }
  });
  it("lets a $reference and ordinary prose through", () => {
    for (const fine of [
      "curl -H \"Authorization: Bearer $TOKEN\" https://x", ["GITHUB_TOKEN=$", "{GITHUB_TOKEN}"].join(""), "GITHUB_TOKEN=$GITHUB_TOKEN", "the token is checked hourly",
      "HTTP/2 200\nx-robots-tag: noindex", "Basic authentication failed", "Basic configuration check", "Basic troubleshooting guide",
      "PWD=/home/user/project", "pwd: /home/user/project", "curl -u \"$API_USER:$API_PASS\" https://x", "sort -u names.txt",
      "docker run -u 1000:1000 alpine echo ok", "docker exec --user root:root web nginx -t", "chpst -u joel:joel /usr/bin/check",
      "TOKEN=$MY_TOKEN; curl -s https://example.com", ["TOKEN=$", "{MY_TOKEN}; curl -s https://example.com"].join(""), "curl -u $API_USER:$API_PASS; echo done",
      "SECRET_NAME=example_api_key sc fetch", "API_KEY_FILE=/run/secrets/key ./check.sh", "TOKEN_PATH=/home/user/.cache/token ./check.sh",
      "tokenizer: cl100k_base", "total_tokens: 12345678", "basic /usr/local/bin/check", "Check basic /var/log/syslog",
      "curl https://admin:$API_PASS@example.com/health", "basic scripts/check-health.sh", "Run basic tests/integration",
      '{"secretName": "example_api_key"}', '{"tokenCount": 12345678}', '{"tokenUrl": "https://auth.example.com/token"}', ["curl https://$", "{USER}:$", "{PASS}@example.com/health"].join(""),
    ]) {
      expect(looksLikeCredential(fine), fine).toBe(false);
    }
  });
  it("scans every field that reaches mail, a unit file or status", () => {
    for (const extra of [{ label: frag("deploy DB_PASSWORD=", "hunter2hunter2") }, { condition: frag("curl -u admin:", "supersecret https://x | grep ok") }, { message: frag("use STRIPE_SECRET=", "abcdefgh12345678") }, { summary: frag("MY_API_KEY=", "1234567890abcdef") }]) {
      expect(() => def(extra), JSON.stringify(extra)).toThrow(/credential/u);
    }
  });
  it("withholds the whole evidence tail on a match and keeps 12 lines under 2 KB otherwise", () => {
    expect(evidence(frag("ok\nDB_PASSWORD=", "supersecretpassword\nmore"))).toBe("[evidence withheld: the output matched a credential pattern]");
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    expect(evidence(lines).split("\n")).toEqual(Array.from({ length: 12 }, (_, index) => `line ${index + 28}`));
    expect(new TextEncoder().encode(evidence("x".repeat(9000))).length).toBeLessThanOrEqual(2048);
  });
});

describe("check argv", () => {
  const place = { scope: "/x/worker-scope", shell: "/bin/bash", ssh: "/usr/bin/ssh" };
  it("runs locally under bash with the condition as one argument", () => {
    expect(checkArgv(def({ condition: "curl -sI x | grep -q y" }), place)).toEqual(["/bin/bash", "-c", "curl -sI x | grep -q y"]);
  });
  it("wraps ssh in BatchMode with the command as one remote argument", () => {
    expect(checkArgv(def({ condition: ". ~/.env && bank-cli balance", host: "build-host" }), place)).toEqual(["/usr/bin/ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", "build-host", ". ~/.env && bank-cli balance"]);
  });
  it("fences heavy checks in the host's worker scope", () => {
    expect(checkArgv(def({ condition: "make", heavy: true }), place)).toEqual(["/x/worker-scope", "--name", "hostwatch", "--", "/bin/bash", "-c", "make"]);
    expect(() => checkArgv(def({ condition: "make", heavy: true }), { shell: "bash", ssh: "ssh" })).toThrow(/worker scope/u);
  });
});

describe("fire modes and dedupe", () => {
  it("compares all captured output, ignoring trailing whitespace, only on request", () => {
    const tail = "\nkey".repeat(13);
    const results = [ok(`a${tail}`), ok(`b${tail}`), ok(`b${tail} \t\n`), fail(1, "absent"), ok(`b${tail}`)];
    expect(tick(def({ condition: "c" }), results).mailed).toEqual([true, false, false, false, true]);
    const made = def({ condition: "c", dedupeOn: "output" });
    expect(tick(made, results).mailed).toEqual([true, true, false, false, true]);
    const silent = tick(made, [ok("abc"), fail(1, "absent")]).state;
    expect(silent.lastOutputHash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(JSON.stringify(silent)).not.toContain("absent");
    expect(tick(def({ condition: "c", dedupeOn: "output", fire: "failure" }), [fail(1, "a"), fail(1, "b"), fail(1, "b")]).mailed).toEqual([true, true, false]);
  });

  it("refuses output dedupe when there's no matching repeat to suppress", () => {
    const request = { condition: "c", dedupeOn: "output" } as const;
    for (const change of [{ condition: undefined }, { kind: "once" }, { fire: "always" }, { dedupe: false }] as const) {
      expect(() => def({ ...request, ...change })).toThrow(/dedupeOn/u);
    }
    expect(() => armRequestFrom({ ...base, dedupeOn: "unknown" })).toThrow(/dedupeOn/u);
  });

  it("wakes only for a still-matching deduped condition, even after reloading pending mail", async () => {
    const made = def({ condition: "c", label: "a".repeat(256), quiet: true });
    const { state } = tick(made, [ok(), ok()]);
    const mail = expiryMail(made, state, "", new Date(T0 + DAY_MS).toISOString());
    expect(mail.summary).toMatch(/^Watch expired while still matching: a+$/u);
    expect(mail.summary).toHaveLength(280);
    expect(mail.body).toContain(`It was still matching at the last check. Its last mail was for ${new Date(T0).toISOString()}.`);
    const { f, id, read } = await setup({ quiet: true });
    await writeFile(nodePath.join(f.host.root, id, "state.json"), JSON.stringify(queue(state, mail)));
    const stored = await read();
    if (stored === null || stored.pending === null) {throw new Error("lost pending expiry");}
    expect(deliveries(made, stored.pending.mail)).toMatchObject([{ quiet: false, to: base.owner }]);
    for (const other of [def(), def({ condition: "c", dedupe: false }), def({ condition: "c", fire: "always" })]) {
      expect(deliveries(other, expiryMail(other, state, "", ""))[0]?.quiet).toBe(true);
    }
    expect(deliveries(made, expiryMail(made, tick(made, [ok(), fail(1)]).state, "", ""))[0]?.quiet).toBe(true);
  });

  it("success mails on exit 0, once per outcome change", () => {
    expect(tick(def({ condition: "c" }), [fail(1), ok(), ok(), fail(1), ok()]).mailed).toEqual([false, true, false, false, true]);
  });
  it("failure mails on nonzero or timeout, for liveness", () => {
    const timeout: ExecResult = { code: null, stderr: "", stdout: "", timedOut: true };
    expect(tick(def({ condition: "c", fire: "failure" }), [ok(), fail(2), fail(2), ok(), timeout]).mailed).toEqual([false, true, false, false, true]);
  });
  it("always is a heartbeat and dedupe false mails every matching tick", () => {
    expect(tick(def({ condition: "c", fire: "always" }), [ok(), fail(1), ok()]).mailed).toEqual([true, true, true]);
    expect(tick(def({ condition: "c", dedupe: false }), [ok(), ok(), fail(1), ok()]).mailed).toEqual([true, true, false, true]);
    expect(tick(def(), [null, null]).mailed).toEqual([true, true]);
  });
  it("a once watch is done after its first mail", () => {
    expect(tick(def({ condition: "c", kind: "once" }), [fail(1), ok()]).state).toMatchObject({ fires: 1, status: "done" });
  });
});

describe("deliveries", () => {
  const mail: Mail = { body: "b", kind: "fire", summary: "s" };
  it("signs as the owner, except mail to the owner, which the relay signs with no cc", () => {
    const sends = deliveries(def({ cc: ["fleet/desk"], to: ["switchboard/ea", "switchboard"] }), mail);
    expect(sends.map(({ key, cc, quiet }) => ({ cc, key, quiet }))).toEqual([
      { cc: [], key: "peons/desk>switchboard/ea", quiet: false },
      { cc: ["fleet/desk"], key: "switchboard/ea>switchboard", quiet: false },
    ]);
  });
  it("gives cc its own quiet owner-signed copy when the owner only mails itself", () => {
    expect(deliveries(def({ cc: ["fleet/desk"] }), mail).map(({ key, cc, quiet }) => ({ cc, key, quiet }))).toEqual([
      { cc: [], key: "peons/desk>switchboard/ea", quiet: false },
      { cc: [], key: "switchboard/ea>fleet/desk", quiet: true },
    ]);
  });
  it("keeps the last check at the end of a long expiry summary", () => {
    const at = new Date(T0).toISOString();
    const made = { ...def({ condition: "c" }), label: "a".repeat(280) };
    const lastCheck = { at, exitCode: 3, matched: false, timedOut: false };
    const state = { ...initialState, lastCheck, ticks: 217 };
    const expiry = expiryMail(made, state, "", at);
    expect(expiry.summary).toMatch(/^Watch expired without firing: a+ \(last check exited 3\)$/u);
    expect(expiry.summary.length).toBeLessThanOrEqual(280);
    expect(expiry.body).toContain(`It never fired in 217 ticks. The last check at ${at} exited 3.`);
    expect(expiry.body).toContain("run the condition by hand");
    const timeout = expiryMail(made, { ...state, lastCheck: { ...lastCheck, exitCode: null, timedOut: true } }, "", at);
    expect(timeout.summary).toMatch(/\(last check timed out\)$/u);
    expect(timeout.body).toContain(`The last check at ${at} timed out.`);
    expect(timeout.body).toContain("run the condition by hand");
    const signalled = expiryMail(made, { ...state, lastCheck: { ...lastCheck, exitCode: null } }, "", at);
    expect(signalled.summary).toMatch(/\(last check ended by signal\)$/u);
    expect(signalled.body).toContain(`The last check at ${at} ended by signal.`);
  });

  it("only suggests checking unexpected non-matches on success watches", () => {
    const at = new Date(T0).toISOString();
    for (const [fire, exitCode] of [["success", 1], ["failure", 0], ["failure", 3], ["always", 3]] as const) {
      const lastCheck = { at, exitCode, matched: fire === "always" || exitCode === 3, timedOut: false };
      const expiry = expiryMail(def({ condition: "c", fire }), { ...initialState, lastCheck, ticks: 1 }, "", at);
      expect(expiry.body).not.toContain("run the condition by hand");
      if (fire === "failure" && exitCode === 0) {expect(expiry.summary).toContain("(last check exited 0)");}
    }
    expect(expiryMail(def(), initialState, "", at).body).not.toContain("last check");
  });

  it("expiry is one quiet mail to the owner, and peons/desk's own expiry is signed by its relay", () => {
    const expiry: Mail = { body: "b", kind: "expired", summary: "s" };
    expect(deliveries(def({ cc: ["fleet/desk"], to: ["switchboard"] }), expiry).map((each) => each.key)).toEqual(["peons/desk>switchboard/ea"]);
    expect(deliveries(def({ owner: "peons/desk", to: ["switchboard/ea"] }), expiry).map((each) => each.key)).toEqual(["peons/hostwatch>peons/desk"]);
  });
  it("sends every value as --flag=value so a markdown list is never read as flags", () => {
    const [delivery] = deliveries(def({ to: ["switchboard"] }), mail);
    if (delivery === undefined) {throw new Error("no delivery");}
    const argv = sendArgv("ratking", delivery, { body: "- Check dashboard\n- Restart worker\n---", kind: "fire", summary: "-leading dash" }, base.owner);
    expect(argv).toEqual(["ratking", "send", "--as=switchboard/ea", "--to=switchboard", "--summary=-leading dash", "--body=- Check dashboard\n- Restart worker\n---", "--json"]);
    expect(argv).not.toContain("--allow-secret");
  });
});

describe("schedule and units", () => {
  it("anchors interval calendars at the watch's creation time, in UTC", () => {
    expect(intervalCalendar(600, "2026-12-06T15:39:09.000Z")).toBe("*-*-* *:09/10:09 UTC");
    expect(intervalCalendar(120, "2026-12-06T15:39:09.000Z")).toBe("*-*-* *:01/2:09 UTC");
    expect(intervalCalendar(3600, "2026-12-06T15:39:09.000Z")).toBe("*-*-* 00/1:39:09 UTC");
    expect(intervalCalendar(14_400, "2026-12-06T15:39:09.000Z")).toBe("*-*-* 03/4:39:09 UTC");
    expect(intervalCalendar(86_400, "2026-12-06T15:36:33.460Z")).toBe("*-*-* 15:36:33 UTC");
    // Over a day there is nothing to round up to: rounding down would run the watch more often than asked.
    expect([roundInterval(90), roundInterval(600), roundInterval(1000), roundInterval(86_400), roundInterval(100_000)]).toEqual([120, 600, 1200, 86_400, undefined]);
  });
  it("gives every timer one calendar trigger that catches up after a reboot", () => {
    const timer = timerUnit(def({ condition: "c" }));
    expect(timer).toContain("OnCalendar=*-*-* *:01/2:09 UTC\nPersistent=true");
    expect(timer).not.toMatch(/OnActiveSec|OnUnitActiveSec/u);
    expect(timerUnit(def({ intervalSeconds: undefined, kind: "once", onCalendar: "2026-12-07 09:00:00" }))).toContain("OnCalendar=2026-12-07 09:00:00\nPersistent=true");
  });
  it("runs a stable node with an EnvironmentFile and a start budget that covers every send", () => {
    const made = def({ condition: "c", label: "50% done\nnext", to: ["switchboard", "fleet/desk"] });
    const unit = serviceUnit(made, { cli: "/home/u/.local/share/host-watch/runner-abc/cli.ts", envFile: "/home/u/.local/state/host-watch/hw-test01/unit.env", node: "/usr/bin/node" });
    expect(unit).toContain("ExecStart=/usr/bin/node /home/u/.local/share/host-watch/runner-abc/cli.ts run hw-test01");
    expect(unit).toContain("EnvironmentFile=/home/u/.local/state/host-watch/hw-test01/unit.env");
    expect(unit).not.toContain("Environment=PATH");
    expect(unit).toContain("Description=host-watch hw-test01: 50%% done next");
    const budget = Number(/TimeoutStartSec=(?<seconds>\d+)/u.exec(unit)?.groups?.seconds);
    expect(budget).toBeGreaterThanOrEqual(60 + 15 + 3 * 3 * 65 + 60 + MAX_LOOKUPS * (3 + 5) + 65);
  });
  it("refuses unit values that would need quoting instead of quoting them", () => {
    expect(() => envFile({ HOSTWATCH_ROOT: "/home/u/$foo" })).toThrow(/quoting/u);
    expect(() => envFile({ TMPDIR: "/tmp/a\nb" })).toThrow(/quoting/u);
    expect(() => serviceUnit(def(), { cli: "/x y/cli.ts", envFile: "/e", node: "/usr/bin/node" })).toThrow(/quoting/u);
    expect(envFile({ PATH: "/home/u/.local/share/mise/shims:/usr/bin", TMPDIR: "/home/u/.cache/host-watch/tmp" })).toBe("PATH=/home/u/.local/share/mise/shims:/usr/bin\nTMPDIR=/home/u/.cache/host-watch/tmp\n");
  });
});

const setup = async (options: Partial<ArmRequest> = {}) => {
  const f = await fake();
  const id = "hw-outbox";
  await arm(f.host, { ...base, condition: "c", dedupe: true, id, ...options }, OP);
  return {
    f, id, read: async () => await loadState(f.host, id),
    runTick: async (...results: (ExecResult | Error)[]) => {
      f.sends.push(...results);
      return await run(f.host, id);
    },
    timer: async () => await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-outbox.timer")),
  };
};

const queuedBatch = (offset: number) => Array.from({ length: MAX_LOOKUPS }, (_, i) => lookupResult("queued", String(offset + i)));
const fillSlots = async (f: Fake, id: string, count: number, to: string) => {
  const awaiting = Array.from({ length: count }, (_, index) => ({
    ambiguous: false, attempts: 0, deliverBy: new Date(T0 + 60_000).toISOString(), firedAt: new Date(T0).toISOString(), id: String(index),
    key: `${base.owner}>${to}`, mail: { body: "alarm", kind: "fire", summary: "test" }, nextAttemptAt: 0,
  }));
  const state = await loadState(f.host, id) ?? initialState;
  await writeFile(nodePath.join(f.host.root, id, "state.json"), JSON.stringify({ ...state, awaiting }));
};

const notice = "Automatic alarm from your own watch. No reply needed: a reply would go to peons/desk, not to you or the watch.";

describe("check health", () => {
  it("persists mixed crashes, wakes only the owner once, then fires before quiet recovery", async () => {
    const { f, id, read, runTick } = await setup({ cc: ["copy"], kind: "once", quiet: true, to: ["target"] });
    f.checks.push(fail(126), fail(192), fail(141, "broken pipe"), fail(127), ok());
    await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(0);
    await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(1);
    const alert = sendsIn(f)[0] ?? [];
    expect(route(alert)).toBe(`${def().relay}>${base.owner}`);
    expect(flags(alert, "--cc")).toEqual([]);
    expect(alert).not.toContain("--quiet");
    expect(flag(alert, "--body")).toContain("Check exited 141. Output tail:\n```\nbroken pipe");
    expect(await read()).toMatchObject({ fires: 0, lastFireAt: null, lastOutcome: "nomatch", status: "active" });
    const shown = await status(f.host, id, OP);
    for (const line of [showStatus(shown), showListing(await list(f.host, OP))]) {
      expect(line).toContain(`check failing since ${new Date(T0).toISOString()}, 4 in a row`);
    }
    expect(shown.log.filter((line) => line.includes('"checked"') && line.includes('"checkFailure"'))).toHaveLength(4);
    expect(await runTick()).toBe("fired");
    expect(sendsIn(f).map((args) => flag(args, "--to"))).toEqual([base.owner, "target", base.owner]);
    expect(sendsIn(f)[2]).toContain("--quiet");
    expect(await read()).toMatchObject({ fires: 1, status: "done" });
  });

  it.each([1, 2, 3, 5, 20, 128, 193, 255])("exit %i breaks a streak and recovers only once", async (code) => {
    const { f, runTick } = await setup();
    f.checks.push(fail(141), fail(141), fail(code), fail(129), { ...ok(), code: null }, { ...ok(), timedOut: true }, fail(code), fail(code));
    await runTick(); await runTick(); await runTick(); await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(0);
    await runTick(); await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(2);
    expect(flag(sendsIn(f)[0] ?? [], "--body")).toContain("timed out after 60s");
  });

  it.each(["failure", "always"] as const)("leaves %s alone", async (fire) => {
    const { f, runTick, read } = await setup({ fire });
    f.checks.push(fail(141), fail(141), fail(141));
    await runTick(); await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(fire === "failure" ? 1 : 3);
    expect(await read()).not.toHaveProperty("checkFailure");
  });

  it.each(["u@remote: Permission denied (publickey,password).", "u@domain.example@remote: Permission denied (publickey).", "Host key verification failed."])("warns after three ssh refusals: %s", async (line) => {
    const { f, runTick, read } = await setup({ host: "remote" });
    const denied = { ...fail(255), stderr: `banner\r\n${line}\r\n` };
    f.checks.push(denied, denied, denied, denied, fail(1), fail(1));
    await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(0);
    await runTick(); await runTick();
    const state = await read();
    expect(state?.checkFailure).toEqual({ count: 4, crashes: 3, kind: "crash", since: new Date(T0).toISOString(), told: true });
    expect(sendsIn(f)).toHaveLength(1);
    const body = flag(sendsIn(f)[0] ?? [], "--body");
    if (line === "Host key verification failed.") {
      expect(body).toContain("ssh doesn't know this machine's key, or it has changed. Find out why before accepting it.");
      expect(body).not.toContain("have the key added");
    } else {
      expect(body).toContain("ssh refused the sign-in. Check the host name, leave host out for this machine, or have the key added.");
    }
    await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(2);
  });

  it("only accelerates ssh's own refusal lines on remote exit 255", () => {
    const line = "u@remote: Permission denied (publickey).";
    const remote = def({ condition: "c", host: "remote" });
    for (const output of ["ssh: connect to host remote port 22: Connection timed out", "Connection refused", "Could not resolve hostname", "Permission denied", `log: ${line}`, "Host key verification failed. extra"]) {
      const result = fail(255, output);
      expect(tick(remote, [result, result, result]).state.checkFailure?.kind).toBe("ssh");
    }
    expect(tick(remote, [fail(1, line)]).state.checkFailure).toBeUndefined();
    expect(tick(def({ condition: "c" }), [fail(255, line)]).state.checkFailure).toBeUndefined();
    expect(tick(remote, [fail(255, line), fail(255, line), fail(255, line)]).state.pendingNotice?.notice).toBe("failing");
  });

  it("requires a whole uninterrupted day of ssh failures", async () => {
    const { f, runTick } = await setup({ host: "remote" });
    f.checks.push(fail(255), fail(2), fail(255), fail(255), fail(255), fail(255));
    await runTick(); f.clock.now += DAY_MS; await runTick(); await runTick(); await runTick();
    f.clock.now += DAY_MS - 1; await runTick();
    expect(sendsIn(f)).toHaveLength(0);
    f.clock.now += 1; await runTick();
    expect(flag(sendsIn(f)[0] ?? [], "--body")).toContain("over ssh for a day");
  });

  it("fires again after a brief ssh outage", () => {
    const online = tick(def({ condition: "c", host: "remote" }), [ok(), fail(255), ok()]);
    expect(online.mailed).toEqual([true, false, true]);
    expect(online.state.fires).toBe(2);
  });

  it("counts the entire mixed outage but requires consecutive crashes for an early wake", async () => {
    const { f, runTick, read } = await setup({ host: "remote" });
    const timeout = { ...ok(), timedOut: true };
    f.checks.push(fail(255), timeout, fail(255), timeout, fail(255), timeout);
    await runTick(); await runTick(); await runTick();
    f.clock.now += DAY_MS - 1;
    await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(0);
    f.clock.now += 1;
    await runTick();
    expect(await read()).toMatchObject({ checkFailure: { count: 6, since: new Date(T0).toISOString() } });
    expect(flag(sendsIn(f)[0] ?? [], "--body")).toContain(`6 times in a row since ${new Date(T0).toISOString()}`);
  });

  it("wakes on the third consecutive crash inside a mixed outage", async () => {
    const { f, runTick } = await setup({ host: "remote" });
    f.checks.push(fail(126), fail(255), fail(141), fail(127), fail(141));
    await runTick(); await runTick(); await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(0);
    await runTick();
    expect(flag(sendsIn(f)[0] ?? [], "--body")).toContain("5 times in a row");
  });

  it("limits wakes across restarts, skips untold recoveries and alerts when the day ends", async () => {
    const { f, runTick, read } = await setup();
    const crash = async () => {
      f.checks.push(fail(141), fail(141), fail(141));
      await runTick(); await runTick(); await runTick();
    };
    await crash();
    f.checks.push(fail(1)); await runTick();
    f.clock.now += DAY_MS - 1;
    await crash();
    f.checks.push(fail(1)); await runTick();
    await crash();
    expect(await read()).toMatchObject({ checkFailure: { count: 3, told: false } });
    expect(sendsIn(f)).toHaveLength(2);
    f.clock.now += 1;
    f.checks.push(fail(141), fail(141)); await runTick(); await runTick();
    expect(sendsIn(f)).toHaveLength(3);
    expect(flag(sendsIn(f)[2] ?? [], "--body")).toContain("4 times in a row");
  });

  it("retries owner mail without recording a lost fire", async () => {
    const { f, runTick, read } = await setup();
    f.checks.push(ok(), fail(141), fail(141), fail(141), fail(141), ok());
    await runTick(); await runTick(); await runTick(); await runTick(outboxSend());
    const queued = await read();
    expect(queued?.awaiting).toHaveLength(1);
    await runTick(lookupResult("failed"), fail(3));
    expect(flag(sendsIn(f)[2] ?? [], "--body")).toContain("first copy was dropped");
    f.clock.now += DAY_MS;
    await runTick();
    expect(await read()).toMatchObject({ fires: 2, lastOutcome: "match", lastSendError: null });
    expect(await read()).not.toHaveProperty("deliveryLoss");
  });

  it("warns again on the next failing check after the outbox gives up", async () => {
    const { f, read, runTick } = await setup();
    f.checks.push(...Array.from({ length: 5 }, () => fail(141)));
    await runTick(); await runTick(); await runTick(outboxSend());
    f.clock.now += DAY_MS;
    await runTick(lookupResult("failed"));
    expect(await read()).toMatchObject({ checkFailure: { told: false }, lastWarningAt: new Date(T0).toISOString() });
    await runTick();
    expect(sendsIn(f)).toHaveLength(2);
    expect(flag(sendsIn(f)[1] ?? [], "--body")).toContain("5 times in a row");
  });

  it("saves the settled fire before an interrupted recovery send", async () => {
    const { f, read, runTick } = await setup();
    f.checks.push(fail(141), fail(141), fail(141), ok(), fail(1));
    await runTick(); await runTick(); await runTick();
    await expect(runTick(admitted, new Error("interrupted recovery"))).rejects.toThrow("interrupted recovery");
    expect(await read()).toMatchObject({ fires: 1, lastOutcome: "match", pending: null });
    await runTick();
    expect(await read()).toMatchObject({ fires: 1, lastOutcome: "nomatch", ticks: 5 });
  });

  it("evicts a queued warning rather than deferring a fire in the last slot", async () => {
    const { f, id, read, runTick } = await setup({ to: ["one"] });
    await fillSlots(f, id, FIRE_SLOTS - 1, "one");
    f.checks.push(fail(141), fail(141), fail(141), ok());
    await runTick(); await runTick(); await runTick(...queuedBatch(8), outboxSend("warning"));
    expect(await runTick(...queuedBatch(1), outboxSend("real"))).toBe("fired");
    const state = await read();
    expect(state?.awaiting).toHaveLength(FIRE_SLOTS);
    expect(state?.awaiting?.every((item) => item.mail.kind === "fire")).toBe(true);
    expect(flag(sendsIn(f)[1] ?? [], "--to")).toBe("one");
    const shown = await status(f.host, id, OP);
    expect(showStatus(shown)).toContain("noticeDropped");
    expect(showStatus(shown)).toContain("recovered notice pending");
  });

  it("settles once immediately even with queued warning and recovery", async () => {
    const { f, runTick, read } = await setup({ kind: "once" });
    f.checks.push(fail(141), fail(141), fail(141), ok());
    await runTick(); await runTick(); await runTick(outboxSend());
    expect(await runTick(admitted, outboxSend("quiet"))).toBe("fired");
    expect(await read()).toMatchObject({ awaiting: [], fires: 1, lastFireAt: new Date(T0).toISOString(), status: "done" });
  });

  it("drops an unsent warning on an answer without a stale wake or recovery", async () => {
    const { f, id, runTick } = await setup({ to: ["one"] });
    await fillSlots(f, id, FIRE_SLOTS, "one");
    f.checks.push(fail(141), fail(141), fail(141), fail(1));
    await runTick(); await runTick(); await runTick();
    expect(showStatus(await status(f.host, id, OP))).toContain("failing notice pending");
    await runTick(lookupResult("delivered", "0"), ...queuedBatch(1).slice(0, 3));
    expect(sendsIn(f)).toHaveLength(0);
    expect(showStatus(await status(f.host, id, OP))).not.toContain("notice pending");
  });

  it("does not send a recovery when the warning handoff definitely failed", async () => {
    const { f, runTick } = await setup();
    f.checks.push(fail(141), fail(141), fail(141), fail(1));
    await runTick(); await runTick(); await runTick(fail(3)); await runTick();
    expect(sendsIn(f)).toHaveLength(1);
  });

  it("retries the fire before an earlier failed notice", async () => {
    const { f, id, runTick, read } = await setup({ to: ["one"] });
    f.checks.push(fail(141), fail(141), fail(141), fail(141));
    await runTick(); await runTick(); await runTick(fail(3));
    const saved = await read();
    const noticeRetry = saved?.awaiting?.[0];
    const alarm = { ...noticeRetry, key: `${base.owner}>one`, mail: { body: "alarm", kind: "fire", summary: "alarm" } };
    await writeFile(nodePath.join(f.host.root, id, "state.json"), JSON.stringify({ ...saved, awaiting: [noticeRetry, alarm] }));
    await runTick();
    expect(sendsIn(f).map((args) => flag(args, "--to"))).toEqual([base.owner, "one"]);
  });

  it("drops waiting notices at expiry and hides the inactive streak", async () => {
    const { f, id, runTick, read } = await setup({ timeoutSeconds: 60 });
    f.checks.push(fail(141), fail(141), fail(141));
    await runTick(); await runTick(); await runTick(outboxSend());
    f.clock.now += 60_000;
    expect(await runTick()).toBe("expired");
    expect(await read()).toMatchObject({ awaiting: [], status: "expired" });
    expect(showStatus(await status(f.host, id, OP))).not.toContain("check failing since");
  });

  it("labels stuck notices separately and clears them on cancellation", async () => {
    const { f, id, read, runTick } = await setup();
    f.checks.push(fail(141), fail(141), fail(141));
    await runTick(); await runTick(); await runTick(fail(3));
    expect(showStatus(await status(f.host, id, OP))).toContain("notice stuck since");
    await cancel(f.host, id, OP);
    expect(showStatus(await status(f.host, id, OP))).not.toContain("check failing since");
    expect(await read()).toMatchObject({ awaiting: [], status: "cancelled" });
  });

  it("gives the final slot to a real fire and saves recovery until room returns", async () => {
    const { f, id, read, runTick } = await setup({ kind: "once", to: ["one"] });
    await fillSlots(f, id, FIRE_SLOTS - 1, "one");
    f.checks.push(fail(141), fail(141), fail(141), ok());
    await runTick(); await runTick(); await runTick(...queuedBatch(8), admitted);
    expect(sendsIn(f)).toHaveLength(1);
    await runTick(...queuedBatch(1), outboxSend());
    expect(sendsIn(f)).toHaveLength(2);
    expect(flag(sendsIn(f)[1] ?? [], "--to")).toBe("one");
    const full = await read();
    expect(full?.awaiting).toHaveLength(FIRE_SLOTS);
    const next = full?.awaiting?.[0]?.id;
    await runTick(lookupResult("delivered", next ?? ""), ...queuedBatch(0).slice(1), admitted);
    expect(sendsIn(f)[2]).toContain("--quiet");
  });

  it("saves a missing cwd warning before handoff and resumes after interruption", async () => {
    const { f, runTick, read } = await setup({ cwd: nodePath.join(await tempDir(), "missing") });
    await runTick(); await runTick();
    await expect(runTick(new Error("interrupted"))).rejects.toThrow("interrupted");
    expect(JSON.stringify(await read())).toContain("does not exist");
    await runTick();
    expect(sendsIn(f)).toHaveLength(2);
  });
});

describe("stuck sends", () => {
  it("retries exit 3 next tick, checks through backoff and distinguishes a second incident", async () => {
    const { f, id, read, runTick } = await setup({ fire: "failure" });
    f.checks.push(fail(1, "first"), fail(1), ok(), fail(1, "second"), fail(1), fail(1));
    await runTick(fail(3, "offline"));
    expect(await read()).toMatchObject({ awaiting: [{ attempts: 0, id: null }], fires: 1, pending: null });
    await runTick(fail(3, "still down"));
    expect(checksIn(f)).toHaveLength(2);
    expect(sendsIn(f)).toHaveLength(2);
    expect(flag(sendsIn(f)[1] ?? [], "--body")).toContain("the first copy was dropped");
    await runTick();
    await runTick(admitted);
    expect(flag(sendsIn(f)[2] ?? [], "--body")).toContain("second");
    const shown = showStatus({ ...await status(f.host, id, OP), log: [] });
    expect(shown).toContain(`alarm stuck since ${new Date(T0).toISOString()} · last error: exit 3: still down`);
    f.clock.now += 600_000;
    await runTick(admitted);
    await runTick();
    expect(sendsIn(f)).toHaveLength(4);
    expect(flag(sendsIn(f)[3] ?? [], "--body")).toContain("first");
    expect(await read()).toMatchObject({ awaiting: [], fires: 2, ticks: 6 });
  });

  it.each([true, false])("marks possible duplicates on timeout or signal (timeout: %s)", async (timedOut) => {
    const { f, runTick } = await setup();
    await runTick({ ...ok(), code: timedOut ? 0 : null, timedOut });
    await runTick(admitted);
    expect(flag(sendsIn(f)[1] ?? [], "--body")).toContain("the first copy may also have arrived");
  });

  it("reserves a stuck retry before a crash and holds once open until it lands", async () => {
    const { f, read, runTick, timer } = await setup({ kind: "once" });
    await runTick(fail(3));
    await expect(runTick(new Error("crash"))).rejects.toThrow("crash");
    await runTick();
    expect(await timer()).toBe(true);
    expect(await read()).toMatchObject({ awaiting: [{ attempts: 1, nextAttemptAt: T0 + 600_000 }] });
    f.clock.now += 600_000;
    await runTick(admitted);
    expect(await timer()).toBe(false);
    expect(checksIn(f)).toHaveLength(1);
    expect(sendsIn(f)).toHaveLength(3);
  });

  it("holds expiry for a stuck fire, then records the loss at 24 hours", async () => {
    const { f, read, runTick, timer } = await setup({ timeoutSeconds: 300 });
    await runTick(fail(3));
    f.clock.now += 300_000;
    await runTick(fail(3), admitted);
    expect(await timer()).toBe(true);
    expect(flag(sendsIn(f)[2] ?? [], "--summary")).toContain("Watch expired");
    f.clock.now = T0 + DAY_MS;
    expect(await runTick()).toBe("expired");
    expect(await timer()).toBe(false);
    const state = await read();
    expect(state?.lastSendError).toContain("24 hours");
    expect(sendsIn(f)).toHaveLength(3);
  });

  it("re-arms a continuing failure after giving up on a refused alarm", async () => {
    const { f, read, runTick } = await setup();
    await runTick(fail(3));
    f.clock.now += DAY_MS;
    await runTick(admitted);
    const state = await read();
    expect(state).toMatchObject({ awaiting: [], fires: 2, ticks: 2 });
    expect(state?.lastSendError).toContain("24 hours");
  });

  it("retries behind a full batch of queued ids without an extra lookup", async () => {
    const { f, id, read, runTick } = await setup({ to: ["fleet/desk"] });
    await fillSlots(f, id, MAX_LOOKUPS, "fleet/desk");
    await runTick(...queuedBatch(0), fail(3));
    await runTick(...queuedBatch(0), admitted);
    const state = await read();
    expect(state?.awaiting).toHaveLength(MAX_LOOKUPS);
    expect(sendsIn(f)).toHaveLength(2);
    expect(f.calls.filter(([, verb]) => verb === "delivery")).toHaveLength(2 * MAX_LOOKUPS);
  });

  it("adds the relay warning exactly once to legacy pending mail and its replacement, never to separate cc", async () => {
    const { f, id, read, runTick } = await setup({ cc: ["fleet/desk"] });
    const mail = { body: "old body", kind: "fire", summary: "old" };
    await writeFile(nodePath.join(f.host.root, id, "state.json"), JSON.stringify({ ...initialState, pending: mail }));
    await runTick(fail(3), admitted);
    const saved = await read();
    expect(saved?.awaiting?.[0]?.mail).toEqual(mail);
    await runTick(admitted);
    const bodies = sendsIn(f).map((args) => flag(args, "--body"));
    expect(bodies[0]).toBe(`${notice}\n\nold body`);
    expect(bodies[1]).toBe("old body");
    expect(bodies[2]?.split(notice)).toHaveLength(2);
    expect(bodies[2]).toContain(`${notice}\n\nold body`);
  });

  it("leaves owner-signed mail with inline cc alone", async () => {
    const { f, runTick } = await setup({ cc: ["fleet/desk"], to: [base.owner, "switchboard"] });
    await runTick();
    const [self = [], other = []] = sendsIn(f);
    expect(flag(self, "--body")).toBe(`${notice}\n\n${flag(other, "--body")}`);
    expect(flag(other, "--body")).not.toContain("No reply needed");
    expect(flag(other, "--cc")).toBe("fleet/desk");
  });
});

describe("outbox receipts", () => {
  it("keeps probing and fires on a new failure while an earlier alarm awaits delivery", async () => {
    const { f, id, read, runTick } = await setup({ fire: "failure" });
    f.checks.push(fail(1), fail(1), ok(), fail(1), fail(1));
    await runTick(outboxSend());
    expect(showStatus(await status(f.host, id, OP))).toContain("Awaiting delivery:");
    await runTick(lookupResult("queued"));
    await runTick(lookupResult("unknown"));
    await runTick(lookupResult("queued"), outboxSend("second"));
    const state = await read();
    expect(state?.awaiting?.map((item) => item.id)).toEqual(["first", "second"]);
    await runTick(lookupResult("delivered"), lookupResult("delivered", "second"));
    expect(await read()).toMatchObject({ awaiting: [], fires: 2, ticks: 5 });
    expect(sendsIn(f)).toHaveLength(2);
  });

  it.each(["Rejected", "NotAttempted", "Uncertain"])("replaces only the dropped route after %s", async (code) => {
    const { f, id, read, runTick } = await setup({ to: ["fleet/desk", "switchboard"] });
    await runTick(admitted, outboxSend());
    f.clock.now += 30_000;
    await runTick(lookupResult("failed", "first", code), admitted);
    await runTick();
    expect(sendsIn(f).map(route)).toEqual(["switchboard/ea>fleet/desk", "switchboard/ea>switchboard", "switchboard/ea>switchboard"]);
    const body = flag(sendsIn(f).at(-1) ?? [], "--body");
    expect(body).toContain(`First fired ${new Date(T0).toISOString()}`);
    expect(body).toContain(code === "Uncertain" ? "may also have arrived" : "was dropped");
    const shown = await status(f.host, id, OP);
    expect(shown.log.join(" ")).toContain("sentAgain");
    expect(await read()).toMatchObject({ awaiting: [], fires: 1 });
  });

  it.each([lookupResult("queued"), lookupResult("unknown"), fail(2, "unknown command"), lookupResult("delivered", "wrong")])("waits through grace for %j", async (result) => {
    const { f, read, runTick } = await setup();
    await runTick(outboxSend());
    f.clock.now += 179_999;
    await runTick(result);
    expect(sendsIn(f)).toHaveLength(1);
    f.clock.now += 2;
    await runTick(result, admitted);
    expect(flag(sendsIn(f)[1] ?? [], "--body")).toContain("may also have arrived");
    expect(sendsIn(f)).toHaveLength(2);
    expect(await read()).toMatchObject({ awaiting: [], ticks: 3 });
  });

  it("holds expiry open even if only the earlier fire is queued", async () => {
    const { f, read, runTick, timer } = await setup({ timeoutSeconds: 60 });
    await runTick(outboxSend());
    f.clock.now += 61_000;
    expect(await runTick(lookupResult("queued"), admitted)).toBe("awaiting");
    expect(await timer()).toBe(true);
    expect(await runTick(lookupResult("delivered"))).toBe("expired");
    expect(await timer()).toBe(false);
    expect(await read()).toMatchObject({ status: "expired", ticks: 1 });
    expect(sendsIn(f)).toHaveLength(2);
  });

  it("cancel abandons tracking without another lookup or resend", async () => {
    const { f, id, runTick, timer } = await setup({ kind: "once" });
    await runTick(outboxSend());
    await cancel(f.host, id, OP);
    expect(await runTick()).toBe("stopped");
    expect(await timer()).toBe(false);
    expect(f.calls.filter(([command]) => command === "ratking")).toHaveLength(1);
  });

  it("does not repeat a saved handoff when a later send crashes before saving", async () => {
    const { f, read, runTick } = await setup({ to: ["fleet/desk", "switchboard"] });
    await expect(runTick(outboxSend(), new Error("crash"))).rejects.toThrow("crash");
    expect(await read()).toMatchObject({ awaiting: [{ id: "first", key: "switchboard/ea>fleet/desk" }] });
    await runTick(lookupResult("queued"), admitted);
    await runTick(lookupResult("delivered"));
    expect(sendsIn(f).map(route)).toEqual(["switchboard/ea>fleet/desk", "switchboard/ea>switchboard", "switchboard/ea>switchboard"]);
  });

  it("backs off after a crash between replacement and save without losing the alarm", async () => {
    const { f, read, runTick } = await setup();
    await runTick(outboxSend());
    await expect(runTick(lookupResult("failed"), new Error("crash"))).rejects.toThrow("crash");
    await runTick();
    expect(sendsIn(f)).toHaveLength(2);
    expect(await read()).toMatchObject({ awaiting: [{ attempts: 1, nextAttemptAt: T0 + 600_000 }] });
    f.clock.now += 600_000;
    await runTick(admitted);
    expect(sendsIn(f)).toHaveLength(3);
    expect(await read()).toMatchObject({ awaiting: [], fires: 1 });
  });

  it.each(["oops", '{"command":"send","ok":true}', '{"command":"send","ok":true,"delivered":{}}'])("limits ambiguous success to one uncertain replacement: %s", async (text) => {
    const { f, read, runTick } = await setup();
    await runTick(ok(text));
    await runTick(ok(text));
    f.clock.now += DAY_MS;
    await runTick();
    expect(sendsIn(f)).toHaveLength(2);
    const state = await read();
    expect(state?.lastSendError).toContain("unreadable");
  });

  it("delivers after both copies are rejected while the check keeps matching", async () => {
    const { f, read, runTick } = await setup();
    await runTick(outboxSend());
    await runTick(lookupResult("failed", "first", "Rejected"), outboxSend("retry"));
    await runTick(lookupResult("failed", "retry", "Rejected"));
    expect(sendsIn(f)).toHaveLength(2);
    f.clock.now += 600_000;
    await runTick(admitted);
    expect(sendsIn(f)).toHaveLength(3);
    expect(flag(sendsIn(f)[2] ?? [], "--body")?.match(/First fired/gu)).toHaveLength(1);
    expect(await read()).toMatchObject({ awaiting: [], fires: 1, ticks: 4 });
  });

  it("caps backoff at two hours", () => {
    expect([0, 1, 2, 3, 4, 5].map((attempt) => backoffMs(attempt) / 60_000)).toEqual([10, 20, 40, 80, 120, 120]);
  });

  it("keeps an expiry retry alive but retires it after 24 hours", async () => {
    const { f, read, runTick, timer } = await setup({ timeoutSeconds: 60 });
    f.clock.now += 60_000;
    await runTick(outboxSend("expiry", f.clock.now));
    await runTick(lookupResult("failed", "expiry"), fail(1));
    expect(await timer()).toBe(true);
    f.clock.now += DAY_MS;
    expect(await runTick()).toBe("expired");
    const state = await read();
    expect(state?.lastSendError).toContain("24 hours");
    expect(await timer()).toBe(false);
    expect(sendsIn(f)).toHaveLength(2);
  });

  it("keeps once active across outright failures and doubles the delay", async () => {
    const { f, read, runTick, timer } = await setup({ kind: "once" });
    await runTick(outboxSend());
    await runTick(lookupResult("failed"), fail(1));
    f.clock.now += 600_000;
    await runTick(fail(1));
    expect(await read()).toMatchObject({ awaiting: [{ attempts: 2, nextAttemptAt: T0 + 1_800_000 }] });
    f.clock.now += 1_199_999;
    await runTick();
    expect(await timer()).toBe(true);
    f.clock.now += 1;
    expect(await runTick(admitted)).toBe("fired");
    expect(await timer()).toBe(false);
    expect(sendsIn(f)).toHaveLength(4);
  });

  it("gives up after a day and re-alarms on the same matching check", async () => {
    const { f, id, read, runTick } = await setup();
    await runTick(outboxSend());
    await runTick(lookupResult("failed"), fail(1));
    f.clock.now += DAY_MS;
    await runTick(outboxSend("fresh", f.clock.now));
    const state = await read();
    expect(state).toMatchObject({ awaiting: [{ attempts: 0, id: "fresh" }], fires: 2 });
    expect(state?.lastSendError).toContain("24 hours");
    const shown = await status(f.host, id, OP);
    expect(shown.log.join(" ")).toContain("deliveryLimit");
    await runTick(lookupResult("queued", "fresh"));
    expect(sendsIn(f)).toHaveLength(3);
  });

  it("defers a second replacement but keeps checking", async () => {
    const { f, id, read, runTick } = await setup({ to: ["switchboard", "fleet/desk"] });
    await runTick(outboxSend(), outboxSend("second"));
    await runTick(lookupResult("failed"), admitted, lookupResult("failed", "second"));
    expect(await read()).toMatchObject({ awaiting: [{ firstDropped: true, id: null, key: "switchboard/ea>fleet/desk" }], ticks: 2 });
    const shown = await status(f.host, id, OP);
    expect(shown.log.join(" ")).toContain("resendDeferred");
    await runTick(admitted);
    expect(await read()).toMatchObject({ awaiting: [], ticks: 3 });
    expect(sendsIn(f).map(route)).toEqual(["switchboard/ea>switchboard", "switchboard/ea>fleet/desk", "switchboard/ea>switchboard", "switchboard/ea>fleet/desk"]);
  });

  it("tracks 4 to plus 8 bundled cc and the nine-route owner-only shape", async () => {
    const cc = Array.from({ length: 8 }, (_, index) => `cc${index}`);
    const four = await setup({ cc, to: ["one", "two", "three", "four"] });
    await four.runTick(...Array.from({ length: 4 }, (_, i) => outboxSend(String(i))));
    expect(sendsIn(four.f)).toHaveLength(4);
    expect(sendsIn(four.f).flatMap((args) => flags(args, "--cc"))).toEqual(cc);
    const nine = await setup({ cc });
    await nine.runTick(...Array.from({ length: 9 }, (_, i) => outboxSend(String(i))));
    expect(sendsIn(nine.f)).toHaveLength(9);
    const state = await nine.read();
    expect(state?.awaiting).toHaveLength(9);
    await nine.runTick(...Array.from({ length: 4 }, (_, i) => lookupResult("queued", String(i))));
    await nine.runTick(...Array.from({ length: 4 }, (_, i) => lookupResult("delivered", String(i + 4))));
    const rotated = await nine.read();
    expect(rotated?.awaiting?.map((item) => item.id)).toEqual(["8", "0", "1", "2", "3"]);
  });

  it("keeps the last mailed hash when a changed match cannot queue", async () => {
    const { f, id, read, runTick } = await setup({ dedupeOn: "output", to: ["one", "two"] });
    f.checks.push(ok("a"), ok("b"), ok("b"), ok("b"));
    await runTick();
    const first = await read();
    await fillSlots(f, id, FIRE_SLOTS - 1, "one");
    await runTick(...queuedBatch(0));
    const deferred = await read();
    expect(deferred?.lastOutputHash).toBe(first?.lastOutputHash);
    expect(deferred?.lastSendError).toContain("awaiting limit");
    await runTick(lookupResult("delivered", "4"), ...queuedBatch(5).slice(0, 3));
    expect(await read()).toMatchObject({ fires: 2 });
    await runTick(...queuedBatch(8));
    expect(await read()).toMatchObject({ fires: 2 });
  });

  it("defers the whole fire when one slot short and retries on the next match", async () => {
    const { f, id, read, runTick } = await setup({ to: ["one", "two"] });
    await fillSlots(f, id, FIRE_SLOTS - 1, "one");
    await runTick(...queuedBatch(0));
    expect(sendsIn(f)).toHaveLength(0);
    const deferred = await read();
    expect(deferred?.lastOutcome).toBeNull();
    expect(deferred?.lastSendError).toContain("awaiting limit");
    await runTick(lookupResult("delivered", "4"), ...queuedBatch(5).slice(0, 3), outboxSend("a"), outboxSend("b"));
    expect(sendsIn(f)).toHaveLength(2);
    const state = await read();
    expect(state?.awaiting).toHaveLength(FIRE_SLOTS);
    expect(state?.fires).toBe(1);
  });

  it.each([
    { earlier: true, kind: "repeat" },
    { earlier: false, kind: "repeat" },
    { earlier: false, kind: "once" },
  ] as const)("wakes at expiry after a deferred $kind match (earlier fire: $earlier)", async ({ earlier, kind }) => {
    const { f, id, read, runTick } = await setup({ kind, quiet: true, timeoutSeconds: 60, to: ["one"] });
    if (earlier) {
      f.checks.push(ok(), fail(1));
      await runTick();
      await runTick();
    }
    await fillSlots(f, id, FIRE_SLOTS, "one");
    await runTick(...queuedBatch(0));
    const deferred = await read();
    expect(deferred?.lastSendError).toContain("awaiting limit");
    expect(deferred?.lastOutcome).toBe(earlier ? "nomatch" : null);
    f.clock.now += 60_000;
    await runTick(...queuedBatch(4), admitted);
    const expiry = sendsIn(f).at(-1) ?? [];
    expect(flag(expiry, "--summary")).toBe("Watch expired while still matching: Sweep due");
    expect(flag(expiry, "--body")).toContain(earlier ? `Its last mail was for ${new Date(T0).toISOString()}.` : "No mail about it got out.");
    expect(expiry).not.toContain("--quiet");
  });

  it("wakes at expiry when giving up a day-old alarm resets the mailed outcome", async () => {
    const { f, read, runTick } = await setup({ timeoutSeconds: 86_400 });
    await runTick(fail(3));
    f.clock.now += DAY_MS;
    expect(await runTick(admitted)).toBe("expired");
    expect(await read()).toMatchObject({ lastCheck: { matched: true }, lastOutcome: null });
    const expiry = sendsIn(f).at(-1) ?? [];
    expect(flag(expiry, "--summary")).toBe("Watch expired while still matching: Sweep due");
    expect(flag(expiry, "--body")).toContain(`Its last mail was for ${new Date(T0).toISOString()}.`);
    expect(expiry).not.toContain("--quiet");
  });

  it("reserves expiry even with every fire slot occupied", async () => {
    const { f, id, read, runTick, timer } = await setup({ timeoutSeconds: 60, to: ["one"] });
    await fillSlots(f, id, FIRE_SLOTS, "one");
    f.clock.now += 60_000;
    await runTick(...queuedBatch(0), outboxSend("expiry"));
    expect(sendsIn(f)).toHaveLength(1);
    const state = await read();
    expect(state?.awaiting).toHaveLength(FIRE_SLOTS + 1);
    expect(state?.awaiting?.at(-1)).toMatchObject({ id: "expiry", mail: { kind: "expired" } });
    expect(await timer()).toBe(true);
  });
});

describe("runner", () => {
  it("arms with private state, an env file and an enabled timer, then fires and mails", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "curl -sI x", id: "hw-proof1", quiet: true, to: ["switchboard"] }, OP);
    const dir = nodePath.join(f.host.root, "hw-proof1");
    expect(await modeOf(dir)).toBe(0o700);
    const modes = await Promise.all(["definition.json", "state.json", "unit.env"].map(async (file) => await modeOf(nodePath.join(dir, file))));
    expect(modes).toEqual([0o600, 0o600, 0o600]);
    expect(f.calls).toContainEqual(["systemctl", "--user", "enable", "--now", "hostwatch-hw-proof1.timer"]);
    expect(f.calls).toContainEqual(["systemctl", "--user", "start", "--no-block", "hostwatch-hw-proof1.service"]);
    f.checks.push(ok("HTTP/2 200"));
    expect(await run(f.host, "hw-proof1")).toBe("fired");
    expect(await modeOf(nodePath.join(dir, "lock"))).toBe(0o600);
    const [send = []] = sendsIn(f);
    expect(route(send)).toBe("switchboard/ea>switchboard");
    expect(send).toContain("--quiet");
    expect(flag(send, "--body")).toContain("Check exited 0. Output tail:\n```\nHTTP/2 200\n```");
    f.checks.push(ok("HTTP/2 200"));
    expect(await run(f.host, "hw-proof1")).toBe("checked");
    expect(sendsIn(f)).toHaveLength(1);
  });

  it("refuses a node too old to strip types", async () => {
    const f = await fake();
    const old: Host = { ...f.host, exec: async (argv, options) => (argv[0] === "/usr/bin/node" ? ok("v20.11.0") : await f.host.exec(argv, options)) };
    await expect(arm(old, { ...base, id: "hw-oldnode" }, OP)).rejects.toThrow(/node 22.18/u);
    expect(await exists(nodePath.join(f.host.root, "hw-oldnode"))).toBe(false);
  });

  it("retries only the recipients a partial failure missed, and counts one fire", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "c", id: "hw-partial", to: ["switchboard", "fleet/desk", "switchboard/ea"] }, OP);
    f.sends.push(admitted, fail(1));
    expect(await run(f.host, "hw-partial")).toBe("sendFailed");
    expect(await loadState(f.host, "hw-partial")).toMatchObject({ awaiting: [{ key: "switchboard/ea>fleet/desk" }], fires: 1, pending: null });
    expect(await run(f.host, "hw-partial")).toBe("checked");
    expect(sendsIn(f).map(route)).toEqual(["switchboard/ea>switchboard", "switchboard/ea>fleet/desk", "peons/desk>switchboard/ea", "switchboard/ea>fleet/desk"]);
    expect(await loadState(f.host, "hw-partial")).toMatchObject({ awaiting: [], fires: 1, pending: null });
    expect(checksIn(f)).toHaveLength(2);
  });

  it("keeps a delivery that landed before a crash, so the next tick does not re-send it", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "c", id: "hw-crash01", to: ["switchboard", "fleet/desk"] }, OP);
    f.sends.push(admitted, new Error("killed by TimeoutStartSec"));
    await expect(run(f.host, "hw-crash01")).rejects.toThrow(/killed/u);
    await expect(loadState(f.host, "hw-crash01")).resolves.toMatchObject({ pending: { delivered: ["switchboard/ea>switchboard"] } });
    expect(await run(f.host, "hw-crash01")).toBe("fired");
    expect(sendsIn(f).map(route)).toEqual(["switchboard/ea>switchboard", "switchboard/ea>fleet/desk", "switchboard/ea>fleet/desk"]);
  });

  it("a once watch mails exactly once, removes its units in that run, and never re-checks while a send is pending", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "c", id: "hw-once01", kind: "once" }, OP);
    f.sends.push(fail(1));
    expect(await run(f.host, "hw-once01")).toBe("sendFailed");
    expect(await run(f.host, "hw-once01")).toBe("fired");
    expect(checksIn(f)).toHaveLength(1);
    expect(await loadState(f.host, "hw-once01")).toMatchObject({ fires: 1, status: "done" });
    expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-once01.timer"))).toBe(false);
    // The tick keeps its own .service so systemd keeps its TimeoutStartSec (#380); the next arm sweeps it.
    expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-once01.service"))).toBe(true);
    expect(await run(f.host, "hw-once01")).toBe("stopped");
    expect(sendsIn(f)).toHaveLength(2);
  });

  describe("orphan .service sweep on arm (#380)", () => {
    it("skips four fresh files ahead of both due files without spending a probe", async () => {
      const f = await fake();
      const due = ["hw-old001", "hw-old002"];
      const fresh = ["hw-new001", "hw-new002", "hw-new003", "hw-new004"];
      await finish(f.host, due);
      f.clock.now += DAY_MS - 1000;
      await finish(f.host, fresh);
      f.clock.now += 1000;
      const host: Host = { ...f.host, exec: async (argv, options) => {
        const result = await f.host.exec(argv, options);
        return argv.includes("ActiveState") ? ok("inactive") : result;
      } };
      await arm(host, { ...base, id: "hw-next01" }, OP);
      expect(f.calls.filter((args) => args.includes("ActiveState")).map((args) => args.at(-1))).toEqual(due.map(serviceName));
      expect(leftovers(host, [...fresh, ...due])).toEqual(fresh);
    });

    it("moves past a full batch of persistent failures on the next arm, with at most four probes and one reload", async () => {
      const f = await fake();
      const stuck = ["hw-bad001", "hw-bad002", "hw-bad003", "hw-bad004"];
      const due = ["hw-good01", "hw-good02"];
      await finish(f.host, [...stuck, ...due]);
      f.clock.now += DAY_MS;
      const host: Host = { ...f.host, exec: async (argv, options) => {
        const result = await f.host.exec(argv, options);
        if (!argv.includes("ActiveState")) {return result;}
        return stuck.some((id) => argv.includes(serviceName(id))) ? fail(1) : ok("inactive");
      } };
      const sweep = async (id: string) => {
        f.calls.length = 0;
        await arm(host, { ...base, first: "afterInterval", id }, OP);
        // Exclude the install reload and enable.
        const calls = f.calls.filter(([command]) => command === "systemctl").slice(2);
        expect(calls.filter((args) => args.includes("ActiveState"))).toHaveLength(4);
        return calls.map((args) => args[2]);
      };
      expect(await sweep("hw-next01")).toEqual(["show", "show", "show", "show"]);
      expect(await sweep("hw-next02")).toEqual(["show", "show", "show", "show", "daemon-reload"]);
      expect(leftovers(host, [...stuck, ...due])).toEqual(stuck);
    });

    it.each(["inactive", "failed"])("removes a finished watch's leftover .service when systemd reads %s", async (state) => {
      const { host, service, f } = await sweepSetup(() => ok(`${state}\n`));
      await arm(host, { ...base, condition: "c", id: "hw-sweep2" }, OP);
      expect(await exists(service)).toBe(false);
      expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-sweep2.service"))).toBe(true);
    });

    it.each([
      ["activating", () => ok("activating\n")],
      ["active", () => ok("active\n")],
      ["an empty read", () => ok("")],
      ["a nonzero exit", () => fail(1)],
      ["a thrown read", () => {throw new Error("timed out");}],
      ["a late inactive read", () => ({ ...ok("inactive"), timedOut: true })],
    ] as const)("keeps it on %s, and the arm still succeeds", async (_label, reply) => {
      const { host, service } = await sweepSetup(reply);
      await expect(arm(host, { ...base, condition: "c", id: "hw-sweep2" }, OP)).resolves.toMatchObject({ created: true });
      expect(await exists(service)).toBe(true);
    });

    it("keeps the .service of a watch that ended under a day ago, even when systemd reads inactive", async () => {
      const { host, service } = await sweepSetup(() => ok("inactive\n"), { aged: false });
      await arm(host, { ...base, condition: "c", id: "hw-sweep2" }, OP);
      expect(await exists(service)).toBe(true);
    });

    it("keeps it while the watch's lock is held, even when systemd reads inactive", async () => {
      const { host, service } = await sweepSetup(() => ok("inactive\n"));
      const busy = await host.lock(nodePath.join(host.root, "hw-sweep1", "lock"), 0);
      expect(busy).not.toBeNull();
      await arm(host, { ...base, condition: "c", id: "hw-sweep2" }, OP);
      expect(await exists(service)).toBe(true);
      await busy?.release();
      await arm(host, { ...base, condition: "c", id: "hw-sweep3" }, OP);
      expect(await exists(service)).toBe(false);
    });

    it("never touches the .service of an active watch, even with no timer beside it", async () => {
      const f = await fake();
      const host: Host = { ...f.host, exec: async (argv, options) => (argv.includes("ActiveState") ? ok("inactive\n") : await f.host.exec(argv, options)) };
      await arm(host, { ...base, condition: "c", id: "hw-live01" }, OP);
      await rm(nodePath.join(f.host.unitDir, "hostwatch-hw-live01.timer"), { force: true });
      await arm(host, { ...base, condition: "c", id: "hw-sweep2" }, OP);
      expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-live01.service"))).toBe(true);
    });
  });

  it("delivers a fire mail still pending at expiry before the expiry mail", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "c", id: "hw-expire", timeoutSeconds: 300, to: ["switchboard"] }, OP);
    f.sends.push(fail(1));
    expect(await run(f.host, "hw-expire")).toBe("sendFailed");
    f.clock.now = T0 + 301_000;
    expect(await run(f.host, "hw-expire")).toBe("expired");
    const sends = sendsIn(f);
    expect(sends.map(route)).toEqual(["switchboard/ea>switchboard", "switchboard/ea>switchboard", "peons/desk>switchboard/ea"]);
    const expiry = sends.at(-1) ?? [];
    expect(flag(expiry, "--summary")).toBe("Watch expired while still matching: Sweep due");
    expect(flag(expiry, "--body")).toContain("It fired 1 time(s)");
    expect(flag(expiry, "--body")).toMatch(/The last check at .* exited 0\./u);
    expect(expiry).not.toContain("--quiet");
    expect(flags(expiry, "--cc")).toEqual([]);
    expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-expire.timer"))).toBe(false);
  });

  it("expires a peons/desk watch through its own relay instead of looping on a self-send", async () => {
    const f = await fake();
    await arm(f.host, { ...base, id: "hw-deskexp", owner: "peons/desk", timeoutSeconds: 60, to: ["switchboard/ea"] }, OP);
    f.clock.now = T0 + 61_000;
    expect(await run(f.host, "hw-deskexp")).toBe("expired");
    expect(sendsIn(f).map(route)).toEqual(["peons/hostwatch>peons/desk"]);
  });

  it("returns busy without checking while another tick holds the lock", async () => {
    const lock = memoryLock();
    const f = await fake(lock);
    await arm(f.host, { ...base, condition: "c", id: "hw-busy01" }, OP);
    lock.held.add(nodePath.join(f.host.root, "hw-busy01", "lock"));
    expect(await run(f.host, "hw-busy01")).toBe("busy");
    expect(checksIn(f)).toHaveLength(0);
  });

  it("fails a check whose cwd is gone instead of running it elsewhere", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "./sweep.sh", cwd: "/nonexistent/host-watch-cwd", fire: "failure", id: "hw-cwdgone" }, OP);
    expect(await run(f.host, "hw-cwdgone")).toBe("fired");
    expect(checksIn(f)).toHaveLength(0);
    expect(flag(sendsIn(f)[0] ?? [], "--body")).toContain("cwd /nonexistent/host-watch-cwd does not exist");
  });

  it("is idempotent on the same id and definition, and refuses a different one", async () => {
    const f = await fake();
    await arm(f.host, { ...base, id: "hw-same01" }, OP);
    const again = await arm(f.host, { ...base, id: "hw-same01" }, OP);
    expect(again.created).toBe(false);
    await expect(arm(f.host, { ...base, id: "hw-same01", summary: "Other" }, OP)).rejects.toThrow(RefusedError);
  });

  it("refreshes onto the current runner and keeps state; cancel removes units and stays listed", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "c", id: "hw-refresh" }, OP);
    await run(f.host, "hw-refresh");
    const before = await loadState(f.host, "hw-refresh");
    const done = await refresh(f.host, "hw-refresh", OP);
    expect(done.runner).toContain(f.host.installBase);
    expect(await loadState(f.host, "hw-refresh")).toEqual(before);
    await cancel(f.host, "hw-refresh", OP);
    expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-refresh.timer"))).toBe(false);
    const listed = await list(f.host, OP);
    expect(listed.watches.map((entry) => [entry.definition.id, entry.state.status])).toEqual([["hw-refresh", "cancelled"]]);
    expect(await run(f.host, "hw-refresh")).toBe("stopped");
    const shown = await status(f.host, "hw-refresh", OP);
    expect(shown.state.status).toBe("cancelled");
    await expect(refresh(f.host, "hw-refresh", OP)).rejects.toThrow(/not active/u);
  });

  it("enforces caller authority on arm and cancel", async () => {
    const f = await fake();
    await expect(arm(f.host, { ...base, id: "hw-auth01" }, { kind: "desk", name: "other/desk" })).rejects.toThrow(/may not arm/u);
    await arm(f.host, { ...base, id: "hw-auth01" }, { kind: "desk", name: "switchboard" });
    await expect(cancel(f.host, "hw-auth01", { kind: "desk", name: "other/desk" })).rejects.toThrow(/may not cancel/u);
    await cancel(f.host, "hw-auth01", { kind: "desk", name: "switchboard/ea" });
  });

  it("runs a real check with a timeout and kills the process group", async () => {
    const started = Date.now();
    const result = await execLive(["bash", "-c", "echo before; sleep 30 & wait"], { timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(result.stdout).toContain("before");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("flock", () => {
  const lock = flockLock(FLOCK);

  it("is exclusive, and released by the holder or by its death", async () => {
    const file = nodePath.join(await tempDir(), "lock");
    const first = await lock(file, 0);
    expect(first).not.toBeNull();
    expect(await lock(file, 0)).toBeNull();
    await first?.release();
    const second = await lock(file, 0);
    expect(second).not.toBeNull();
    await second?.release();
    // A holder that dies without releasing (a crash, a reboot) leaves nothing stale behind.
    const holder = spawn(FLOCK, [file, "sleep", "30"], { detached: true, stdio: "ignore" });
    await vi.waitUntil(async () => {
      const probe = await lock(file, 0);
      if (probe !== null) {await probe.release(); return false;}
      return true;
    }, { interval: 20, timeout: 3000 });
    // flock forks the command, which inherits the fd; kill the whole group, as a crash or reboot would.
    if (holder.pid !== undefined) {process.kill(-holder.pid, "SIGKILL");}
    await vi.waitUntil(async () => {
      const probe = await lock(file, 0);
      if (probe === null) {return false;}
      await probe.release();
      return true;
    }, { interval: 20, timeout: 3000 });
  });

  it("cancel waits out a tick in flight, and the tick cannot resurrect the watch", async () => {
    const f = await fake(lock);
    await arm(f.host, { ...base, condition: "c", id: "hw-race01" }, OP);
    const gate = Promise.withResolvers<boolean>();
    const slow: Host = { ...f.host, exec: async (argv, options) => {
      if (argv[0] === "bash") {await gate.promise; return ok();}
      return await f.host.exec(argv, options);
    } };
    const ticking = run(slow, "hw-race01");
    await vi.waitUntil(() => f.calls.length > 0 && checksIn(f).length === 0, { timeout: 2000 });
    await sleep(100);
    const cancelling = cancel(f.host, "hw-race01", OP);
    await sleep(150);
    await expect(loadState(f.host, "hw-race01")).resolves.toMatchObject({ status: "active" });
    gate.resolve(true);
    expect(await ticking).toBe("fired");
    await cancelling;
    await expect(loadState(f.host, "hw-race01")).resolves.toMatchObject({ status: "cancelled" });
  });
});

describe("authority", () => {
  it("callerOf: a desk is PEONS_DESK then RATKING_NAME; an operator only with HOST_WATCH_OPERATOR=1 and no name", () => {
    expect(callerOf({ PEONS_DESK: "other/desk", RATKING_NAME: "switchboard" })).toEqual(desk("other/desk"));
    expect(callerOf({ RATKING_NAME: "switchboard/ea" })).toEqual(desk("switchboard/ea"));
    expect(callerOf({ HOST_WATCH_OPERATOR: "1" })).toEqual(OP);
    expect(callerOf({ HOST_WATCH_OPERATOR: "1", RATKING_NAME: "other/desk" })).toEqual(desk("other/desk"));
    // An empty PEONS_DESK is unset, so it can't hide RATKING_NAME (or let the operator flag through).
    expect(callerOf({ HOST_WATCH_OPERATOR: "1", PEONS_DESK: "", RATKING_NAME: "other/desk" })).toEqual(desk("other/desk"));
    expect(cleanEnv({ HOST_WATCH_OPERATOR: "1", PATH: "/usr/bin", RATKING_NAME: "x/y" })).not.toHaveProperty("HOST_WATCH_OPERATOR");
    for (const env of [{}, { RATKING_NAME: "off" }, { HOST_WATCH_OPERATOR: "yes" }, { CLAUDECODE: "1" }]) {
      expect(() => callerOf(env), JSON.stringify(env)).toThrow(NotAllowedError);
    }
  });

  it("refuses status, refresh, cancel and cc to a plain desk, and lists others' watches as briefs", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "curl -s https://internal.example/private-check", id: "hw-auth02", message: "Private steps." }, desk("switchboard/ea"));
    const other = desk("other/desk");
    await expect(status(f.host, "hw-auth02", other)).rejects.toThrow(NotAllowedError);
    await expect(refresh(f.host, "hw-auth02", other)).rejects.toThrow(NotAllowedError);
    await expect(cancel(f.host, "hw-auth02", other)).rejects.toThrow(NotAllowedError);
    await expect(arm(f.host, { ...base, cc: ["switchboard"], id: "hw-auth03", owner: "other/desk" }, other)).rejects.toThrow(/may not add cc/u);
    const listing = await list(f.host, other);
    expect(listing).toEqual({ others: [{ id: "hw-auth02", label: "Sweep due", next: null, owner: "switchboard/ea" }], watches: [] });
    expect(JSON.stringify(listing)).not.toMatch(/private/u);
    const own = await list(f.host, desk("switchboard/ea"));
    expect(own.watches).toHaveLength(1);
    await expect(status(f.host, "hw-auth02", desk("switchboard"))).resolves.toMatchObject({ definition: { id: "hw-auth02" } });
    await expect(arm(f.host, { ...base, cc: ["fleet/desk"], id: "hw-auth04" }, desk("peons/desk"))).resolves.toMatchObject({ created: true });
  });
});

describe("lock and signals", () => {
  const lock = flockLock(FLOCK);

  it("an aborted cancel stops waiting and cancels nothing later", async () => {
    const f = await fake(lock);
    await arm(f.host, { ...base, id: "hw-abort1" }, OP);
    const holding = await lock(nodePath.join(f.host.root, "hw-abort1", "lock"), 0);
    const controller = new AbortController();
    const cancelling = cancel(f.host, "hw-abort1", OP, controller.signal);
    await sleep(200);
    controller.abort();
    await expect(cancelling).rejects.toThrow(/aborted while waiting.*nothing changed/u);
    await holding?.release();
    await sleep(300);
    await expect(loadState(f.host, "hw-abort1")).resolves.toMatchObject({ status: "active" });
    const probe = await lock(nodePath.join(f.host.root, "hw-abort1", "lock"), 0);
    expect(probe).not.toBeNull();
    await probe?.release();
  });

  it("an abort that lands after the lock is taken releases it and changes nothing", async () => {
    const f = await fake(lock);
    await arm(f.host, { ...base, id: "hw-abort2" }, OP);
    const controller = new AbortController();
    const slow: Host = { ...f.host, lock: async (file, wait, signal) => {
      const held = await lock(file, wait, signal);
      controller.abort();
      return held;
    } };
    await expect(cancel(slow, "hw-abort2", OP, controller.signal)).rejects.toThrow(/aborted; nothing changed/u);
    await expect(loadState(f.host, "hw-abort2")).resolves.toMatchObject({ status: "active" });
  });

  it("notices its flock holder dying while the lock is held", async () => {
    const file = nodePath.join(await tempDir(), "lock");
    const held = await lock(file, 0);
    if (held === null) {throw new Error("not locked");}
    const found = await execLive(["pgrep", "-f", file]);
    const pids = pidsIn(found.stdout);
    // Never kill(0) or a negative id: an empty pgrep must fail the test, not the process group.
    expect(pids.length).toBeGreaterThan(0);
    const children = await Promise.all(pids.map(async (pid) => await execLive(["pgrep", "-P", String(pid)])));
    for (const pid of [...pids, ...children.flatMap((each) => pidsIn(each.stdout))]) {process.kill(pid, "SIGKILL");}
    await vi.waitUntil(() => held.lost.aborted, { interval: 20, timeout: 3000 });
    await held.release();
  });

  it("cancel and refresh change nothing once the lock is lost", async () => {
    const f = await fake();
    await arm(f.host, { ...base, id: "hw-lost02" }, OP);
    const lost = new AbortController();
    lost.abort(new Error("holder died"));
    const host: Host = { ...f.host, lock: async () => {
      await Promise.resolve();
      return { lost: lost.signal, release: async () => {await Promise.resolve();} };
    } };
    await expect(cancel(host, "hw-lost02", OP)).rejects.toThrow(/holder died/u);
    await expect(refresh(host, "hw-lost02", OP)).rejects.toThrow(/holder died/u);
    await expect(loadState(f.host, "hw-lost02")).resolves.toMatchObject({ status: "active" });
  });

  it("an aborted refresh stops waiting and changes nothing", async () => {
    const f = await fake(lock);
    await arm(f.host, { ...base, id: "hw-abort3" }, OP);
    const before = await readFile(nodePath.join(f.host.unitDir, "hostwatch-hw-abort3.service"), "utf-8");
    const holding = await lock(nodePath.join(f.host.root, "hw-abort3", "lock"), 0);
    const controller = new AbortController();
    const refreshing = refresh(f.host, "hw-abort3", OP, controller.signal);
    await sleep(200);
    controller.abort();
    await expect(refreshing).rejects.toThrow(/nothing changed/u);
    await holding?.release();
    await expect(readFile(nodePath.join(f.host.unitDir, "hostwatch-hw-abort3.service"), "utf-8")).resolves.toBe(before);
  });

  it("reads \"locked\" across split output chunks", async () => {
    const dir = await tempDir();
    const split = nodePath.join(dir, "split-flock");
    await writeFile(split, "#!/bin/sh\nprintf loc\nsleep 0.2\nprintf 'ked\\n'\nexec cat >/dev/null\n");
    await chmod(split, 0o755);
    const held = await flockLock(split)(nodePath.join(dir, "lock"), 0);
    expect(held).not.toBeNull();
    await held?.release();
  });

  it("a run that loses its lock kills the check and stops without saving", async () => {
    const f = await fake();
    await arm(f.host, { ...base, condition: "c", id: "hw-lost01" }, OP);
    const losing = new AbortController();
    const host: Host = {
      ...f.host,
      exec: async (argv, options) => {
        if (argv[0] !== "bash") {return await f.host.exec(argv, options);}
        losing.abort(new Error("holder died"));
        expect(options?.signal?.aborted).toBe(true);
        return { code: null, stderr: "", stdout: "", timedOut: false };
      },
      lock: async () => {
        await Promise.resolve();
        return { lost: losing.signal, release: async () => {await Promise.resolve();} };
      },
    };
    await expect(run(host, "hw-lost01")).rejects.toThrow(/holder died/u);
    await expect(loadState(f.host, "hw-lost01")).resolves.toMatchObject({ lastCheck: null, ticks: 0 });
  });
});

describe("stored files and units", () => {
  it("validates stored definitions and state field by field", () => {
    const good = def({ condition: "c" });
    expect(isDefinition(good)).toBe(true);
    for (const bad of [{ createdAt: "not-a-date" }, { to: ["--bad-flag"] }, { cc: ["not valid name"] }, { host: "-oProxyCommand=x" }, { host: "-Jjump@build-host" }, { cwd: "relative" }]) {
      expect(isDefinition({ ...good, ...bad }), JSON.stringify(bad)).toBe(false);
    }
    expect(isState({ ...initialState, lastCheck: {} })).toBe(false);
    expect(isState({ ...initialState, awaiting: [{ id: "missing-mail" }] })).toBe(false);
    expect(isState({ ...initialState, lastCheck: { at: "2026-12-06T15:00:00Z", exitCode: 0, matched: true, timedOut: false } })).toBe(true);
  });

  it("migrates a first-runner state whose pending is a bare mail", async () => {
    const f = await fake();
    await arm(f.host, { ...base, id: "hw-migr01" }, OP);
    const mail: Mail = { body: "b", kind: "fire", summary: "s" };
    await writeFile(nodePath.join(f.host.root, "hw-migr01", "state.json"), JSON.stringify({ ...initialState, pending: mail }));
    await expect(loadState(f.host, "hw-migr01")).resolves.toMatchObject({ pending: { delivered: [], mail } });
    expect(await run(f.host, "hw-migr01")).toBe("fired");
  });

  it("never splits an escaped %% or ends a Description in a backslash", () => {
    const paths = { cli: "/r/cli.ts", envFile: "/s/unit.env", node: "/usr/bin/node" };
    const cut = serviceUnit(def({ label: `${"a".repeat(199)}%done` }), paths);
    expect(/^Description=host-watch hw-test01: (?<text>.*)$/mu.exec(cut)?.groups?.text?.replaceAll("%%", "")).not.toContain("%");
    expect(serviceUnit(def({ label: "trailing\\\\" }), paths)).toMatch(/^Description=host-watch hw-test01: trailing$/mu);
  });

  it("refuses unit values that start with a systemd prefix", () => {
    expect(() => envFile({ TMPDIR: "-/a" })).toThrow(/quoting/u);
    for (const paths of [{ cli: "/r/cli.ts", envFile: "-/s/unit.env", node: "/usr/bin/node" }, { cli: "/r/cli.ts", envFile: "/s/unit.env", node: "-/usr/bin/node" }, { cli: "@/r/cli.ts", envFile: "/s/unit.env", node: "/usr/bin/node" }]) {
      expect(() => serviceUnit(def(), paths), JSON.stringify(paths)).toThrow(/quoting/u);
    }
  });

  it("cleans up a failed arm before unit installation so the same id can retry", async () => {
    const { host } = await fake();
    const request = { ...base, id: "hw-retry" };
    const blocker = nodePath.join(await tempDir(), "file");
    await writeFile(blocker, "");
    const broken = { ...host, tmpDir: nodePath.join(blocker, "tmp") };
    await expect(arm(broken, request, OP)).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(await exists(nodePath.join(host.root, request.id))).toBe(false);
    await expect(arm(host, request, OP)).resolves.toMatchObject({ created: true });
  });

  it("leaves a pre-existing watch folder alone when arm fails", async () => {
    const { host } = await fake();
    const id = "hw-foreign";
    const dir = nodePath.join(host.root, id);
    await mkdir(dir, { recursive: true });
    const file = nodePath.join(dir, "foreign");
    await writeFile(file, "keep");
    await expect(arm(host, { ...base, id }, OP)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(file, "utf-8")).toBe("keep");
  });

  it("removes any unit files when arm fails part-way through installing them", async () => {
    const f = await fake();
    let reloads = 0;
    const host: Host = { ...f.host, exec: async (argv, options) => {
      if (argv.includes("daemon-reload")) {
        reloads += 1;
        if (reloads === 1) {throw new Error("bus went away");}
      }
      return await f.host.exec(argv, options);
    } };
    await expect(arm(host, { ...base, id: "hw-undo01" }, OP)).rejects.toThrow(/bus went away/u);
    expect(await exists(nodePath.join(f.host.unitDir, "hostwatch-hw-undo01.service"))).toBe(false);
    expect(await exists(nodePath.join(f.host.root, "hw-undo01"))).toBe(false);
  });
});

const cliSetup = async (reply = `echo '${admitted.stdout}'`) => {
  const dir = await tempDir();
  const ratking = nodePath.join(dir, "fake-ratking");
  const sent = nodePath.join(dir, "sent.log");
  await writeFile(ratking, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\0' "$arg"; done >> "${sent}"\nprintf '\\001' >> "${sent}"\n${reply}\n`);
  await chmod(ratking, 0o755);
  return {
    env: { HOSTWATCH_INSTALL_BASE: nodePath.join(dir, "share"), HOSTWATCH_NODE: process.execPath, HOSTWATCH_RATKING: ratking, HOSTWATCH_ROOT: nodePath.join(dir, "state"), HOSTWATCH_SYSTEMCTL: "/bin/true", HOSTWATCH_UNIT_DIR: nodePath.join(dir, "units") },
    sent,
  };
};

const cliEnv = (env: Record<string, string>) => ({ HOME: process.env.HOME ?? "/tmp", PATH: "/usr/bin:/bin", ...env });
const operator = (env: Record<string, string>) => ({ ...env, HOST_WATCH_OPERATOR: "1" });
const exited = async (child: ChildProcess) => {
  // It may already have gone; once() would then wait forever.
  if (child.exitCode === null && child.signalCode === null) {await once(child, "exit");}
  return { code: child.exitCode, signal: child.signalCode };
};

const mails = async (sent: string) => {
  const text = await readFile(sent, "utf-8").catch(() => "");
  return text.split("\u0001").filter((each) => each !== "");
};

describe("cli end to end", () => {
  const cli = nodePath.resolve("host-watch/cli.ts");
  const runCli = async (args: readonly string[], env: Record<string, string>) => await execLive([process.execPath, cli, ...args], { env: cliEnv(env), timeoutMs: 30_000 });

  it("arms a private condition folder before the first tick and keeps two state.json files", async () => {
    const { env } = await cliSetup();
    const id = "hw-cursor";
    const condition = 'file="$HOSTWATCH_STATE_DIR/state.json"; if [[ ! -e $file ]]; then echo 1 > "$file"; exit 1; fi; [[ $(<"$file") == 1 ]] || exit 3; echo 2 > "$file"';
    const args = ["arm", "--request", JSON.stringify({ ...base, condition, first: "afterInterval", id })];
    await expect(runCli(args, operator(env))).resolves.toMatchObject({ code: 0 });
    const dir = nodePath.join(env.HOSTWATCH_ROOT, id);
    const folder = nodePath.join(dir, "condition");
    expect(await modeOf(folder)).toBe(0o700);
    const tick1 = await runCli(["run", id], env);
    expect(tick1.stdout).toContain("checked");
    await expect(runCli(args, operator(env))).resolves.toMatchObject({ code: 0 });
    const tick2 = await runCli(["run", id], env);
    expect(tick2.stdout).toContain("fired");
    expect(await readFile(nodePath.join(folder, "state.json"), "utf-8")).toBe("2\n");
    const saved: unknown = JSON.parse(await readFile(nodePath.join(dir, "state.json"), "utf-8"));
    expect(saved).toMatchObject({ fires: 1, ticks: 2 });
  });

  it("keeps a legacy cursor across re-arm and refresh and ignores a condition symlink", async () => {
    const f = await fake();
    const host: Host = { ...f.host, exec: async (argv, options) => argv[0] === "bash" ? await execLive(argv, options) : await f.host.exec(argv, options) };
    const id = "hw-legacy";
    const request = { ...base, condition: '[[ -f "$HOSTWATCH_STATE_DIR/cursor" ]]', id };
    await arm(host, request, OP);
    const dir = nodePath.join(host.root, id);
    const folder = nodePath.join(dir, "condition");
    await rm(folder, { force: true, recursive: true });
    await writeFile(nodePath.join(dir, "cursor"), "1");
    await expect(arm(host, request, OP)).resolves.toMatchObject({ created: false });
    await refresh(host, id, OP);
    expect(await exists(folder)).toBe(false);
    expect(await run(host, id)).toBe("fired");
    await symlink(await tempDir(), folder);
    await run(host, id);
    await expect(loadState(host, id)).resolves.toMatchObject({ lastCheck: { exitCode: 0 }, ticks: 2 });
  });

  it("runs real pipefail checks across runner restarts without systemd", async () => {
    const { env, sent } = await cliSetup();
    const id = "hw-pipe";
    const request = { ...base, condition: "set -o pipefail; yes | head -n 1", id };
    const armed = await runCli(["arm", "--request", JSON.stringify(request)], operator(env));
    expect(armed.code).toBe(0);
    const check = async () => {
      const result = await runCli(["run", id], env);
      expect(result.code).toBe(0);
    };
    await check(); await check(); await check(); await check();
    const sentMail = await mails(sent);
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]).toContain("Check exited 141.");
  });

  it("runs through a symlink to a checkout with spaces, from elsewhere, and refuses old or missing Node", async () => {
    const { env } = await cliSetup();
    const cwd = await tempDir();
    const repo = nodePath.join(cwd, "installed package");
    const bin = nodePath.join(repo, "bin", "host-watch");
    const link = nodePath.join(cwd, "my watch");
    await mkdir(nodePath.dirname(bin), { recursive: true });
    await mkdir(nodePath.join(repo, "host-watch"));
    await copyFile("bin/host-watch", bin);
    await copyFile(cli, nodePath.join(repo, "host-watch", "cli.ts"));
    await copyFile("host-watch/core.ts", nodePath.join(repo, "host-watch", "core.ts"));
    await symlink(bin, link);
    const launch = async (node: string) => await execLive([link, "list"], { cwd, env: cliEnv({ ...env, HOSTWATCH_NODE: node, PEONS_DESK: base.owner }), timeoutMs: 10_000 });
    const result = await launch(process.execPath);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("No host watches");
    const old = nodePath.join(cwd, "old node");
    await writeFile(old, "#!/bin/sh\necho v22.17.1\n", { mode: 0o755 });
    const outdated = await launch(old);
    const missing = await launch(nodePath.join(cwd, "missing"));
    for (const bad of [outdated, missing]) {
      expect(bad.code).toBe(69);
      expect(bad.stderr.trim().split("\n")).toHaveLength(1);
      expect(bad.stderr).toContain("22.18");
    }
  });

  it.each(["", "help", "--help"])("shows a complete wait and mail example for '%s'", async (command) => {
    const { env } = await cliSetup();
    const out = await runCli(command === "" ? [] : [command], env);
    expect(out.code).toBe(command === "" ? 64 : 0);
    const text = out.stdout + out.stderr;
    expect(text).toContain("ratking whoami --json");
    expect(text).toMatch(/PEONS_DESK=.* host-watch arm/u);
    expect(text).toMatch(/send-only.*to/u);
    const example = text.split("\n").find((line) => line.startsWith("{"));
    const request = armRequestFrom(JSON.parse((example ?? "").replace("$name", base.owner)));
    const watch = def(request);
    expect(watch.condition).toContain("test -f");
    expect(watch).toMatchObject({ kind: "once", to: [base.owner] });
  });

  it("teaches a nameless T3 thread how to identify itself without enrolling it", async () => {
    const { env, sent } = await cliSetup();
    const out = await runCli(["arm"], { ...env, T3CODE_THREAD_ID: "thread" });
    expect(out.code).toBe(65);
    expect(out.stderr).toMatch(/thread.*enroll/u);
    expect(out.stderr).toContain("ratking whoami --json");
    expect(out.stderr).toMatch(/PEONS_DESK=.* host-watch arm/u);
    expect(out.stderr).not.toContain("HOST_WATCH_OPERATOR");
    expect(await mails(sent)).toEqual([]);
  });

  it.each([
    { args: [], detail: "arm needs", label: "empty stdin" },
    { args: ["--request", ""], detail: "arm needs", label: "empty request" },
    { args: ["--request", '{"private-data":'], detail: "Unexpected end of JSON input", label: "unfinished object" },
    { args: ["--request", "private-data"], detail: "Unexpected token", label: "non-JSON request" },
  ])("explains $label without reflecting the input", async ({ args, detail }) => {
    const { env } = await cliSetup();
    const out = await runCli(["arm", ...args], { ...env, PEONS_DESK: base.owner });
    expect(out.code).toBe(65);
    expect(out.stderr).toContain(detail);
    expect(out.stderr).toMatch(/--request.*JSON/u);
    expect(out.stderr).toContain("host-watch help");
    expect(out.stderr).not.toContain("private-data");
  });

  it("refuses interactive arm without waiting for JSON", async () => {
    const { env } = await cliSetup();
    const result = await execLive(["script", "-qec", '"$HOSTWATCH_NODE" "$CLI" arm', "/dev/null"], { env: cliEnv({ ...env, CLI: cli, PEONS_DESK: base.owner }), timeoutMs: 10_000 });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(65);
    expect(result.stdout).toMatch(/--request.*JSON/u);
  });

  it("SIGTERM after reservation but before sending costs a backoff, not the alarm", async () => {
    const { env, sent } = await cliSetup(`if [ "$1" = delivery ]; then
      echo '${lookupResult("failed").stdout}'
    elif [ ! -f "$0.initial" ]; then
      touch "$0.initial"
      echo '${outboxSend().stdout}'
    elif [ ! -f "$0.interrupted" ]; then
      touch "$0.interrupted"
      kill -TERM "$PPID"
      exit 1
    else
      echo '${admitted.stdout}'
    fi`);
    const id = "hw-reserve";
    const request = JSON.stringify({ ...base, condition: "true", dedupe: true, id });
    await runCli(["arm", "--request", request], operator(env));
    await runCli(["run", id], env);
    const child = spawn(process.execPath, [cli, "run", id], { env: cliEnv(env), stdio: "ignore" });
    expect(await exited(child)).toMatchObject({ signal: "SIGTERM" });
    const path = nodePath.join(env.HOSTWATCH_ROOT, id, "state.json");
    const state: unknown = JSON.parse(await readFile(path, "utf-8"));
    if (!isState(state)) {throw new Error("bad state");}
    expect(state.awaiting).toMatchObject([{ attempts: 1, id: null }]);
    await runCli(["run", id], env);
    expect(await mails(sent)).toHaveLength(3);
    await writeFile(path, JSON.stringify({ ...state, awaiting: state.awaiting?.map((item) => ({ ...item, nextAttemptAt: Date.now() - 1 })) }));
    await runCli(["run", id], env);
    expect(await mails(sent)).toHaveLength(4);
    expect(JSON.parse(await readFile(path, "utf-8"))).toMatchObject({ awaiting: [], fires: 1 });
  });

  it("keeps a once timer until the fake binary confirms late delivery", async () => {
    const { env, sent } = await cliSetup(`case "$1" in
      send) echo '${outboxSend().stdout}' ;;
      delivery) echo '${lookupResult("delivered").stdout}' ;;
    esac`);
    const request = JSON.stringify({ ...base, id: "hw-late", kind: "once" });
    const armed = await runCli(["arm", "--request", request], operator(env));
    expect(armed.code).toBe(0);
    const first = await runCli(["run", "hw-late"], env);
    expect(first.stdout).toContain("awaiting");
    const timer = nodePath.join(env.HOSTWATCH_UNIT_DIR, "hostwatch-hw-late.timer");
    expect(await exists(timer)).toBe(true);
    const second = await runCli(["run", "hw-late"], env);
    expect(second.stdout).toContain("fired");
    expect(await exists(timer)).toBe(false);
    const calls = await mails(sent);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("--json");
    expect(calls[1]?.split("\0")).toEqual(["delivery", "first", "--as", "peons/desk", "--json", ""]);
    const shown = await runCli(["status", "hw-late"], operator(env));
    expect(shown.stdout).toContain("queued");
    expect(shown.stdout).toContain("landedLate");
  });

  it("shows quiet delivery on CLI arm, list and status, not in another desk's listing", async () => {
    const { env } = await cliSetup();
    const id = "hw-quietcli";
    const armed = await runCli(["arm", "--request", JSON.stringify({ ...base, id, quiet: true })], operator(env));
    const listing = await runCli(["list"], operator(env));
    const shown = await runCli(["status", id], operator(env));
    for (const output of [armed, listing, shown]) {expect(output.stdout).toContain("quiet: doesn't wake the recipient");}
    expect(armed.stdout).toContain("next turn");
    expect(armed.stdout).toContain("drop quiet");
    const other = await runCli(["list"], { ...env, RATKING_NAME: "other/desk" });
    expect(other.stdout).toContain(id);
    expect(other.stdout).not.toContain("quiet:");
  });

  it("arms from an operator shell, runs a tick, and passes a markdown body through ratking intact", async () => {
    const { env, sent } = await cliSetup();
    const request = JSON.stringify({ ...base, condition: "echo checked", fire: "always", id: "hw-cli01", message: "- Check dashboard\n- Restart worker", to: ["switchboard"] });
    const armed = await runCli(["arm", "--request", request], operator(env));
    expect(armed.stderr).toBe("");
    expect(armed.stdout).toContain("Armed hw-cli01");
    const unit = await readFile(nodePath.join(env.HOSTWATCH_UNIT_DIR, "hostwatch-hw-cli01.service"), "utf-8");
    expect(unit).toContain(`ExecStart=${process.execPath} `);
    // run is what the timer calls, with no caller identity at all.
    const ticked = await runCli(["run", "hw-cli01"], env);
    expect(ticked.stdout).toContain("hw-cli01: fired");
    const log = await readFile(sent, "utf-8");
    const [args = ""] = log.split("\u0001");
    const argv = args.split("\0").filter((arg) => arg !== "");
    expect(argv.slice(0, 3)).toEqual(["send", "--as=switchboard/ea", "--to=switchboard"]);
    expect(flag(argv, "--body")).toMatch(/^- Check dashboard\n- Restart worker\n\nCheck exited 0/u);
    const shown = await runCli(["status", "hw-cli01", "--json"], { ...env, RATKING_NAME: "switchboard/ea" });
    expect(JSON.parse(shown.stdout)).toMatchObject({ definition: { id: "hw-cli01" }, state: { fires: 1 } });
  });

  it("arms from stdin", async () => {
    const { env } = await cliSetup();
    const child = spawn(process.execPath, [cli, "arm"], { env: cliEnv(operator(env)), stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(JSON.stringify({ ...base, id: "hw-stdin1" }));
    const output = (async () => {
      let text = "";
      for await (const chunk of child.stdout) {text += String(chunk);}
      return text;
    })();
    expect(await exited(child)).toMatchObject({ code: 0 });
    expect(await output).toContain("Armed hw-stdin1");
  });

  it("gives a shell no authority by default: no name and no operator flag is refused", async () => {
    const { env } = await cliSetup();
    const request = JSON.stringify({ ...base, id: "hw-cli02" });
    const refusals = await Promise.all([{}, { PI_CODING_AGENT: "true" }, { RATKING_NAME: "off" }].map(async (extra) => await runCli(["arm", "--request", request], { ...env, ...extra })));
    for (const refused of refusals) {
      expect(refused.code).toBe(65);
      expect(refused.stderr).toContain("no caller");
    }
    const listed = await runCli(["list"], env);
    expect(listed.code).toBe(65);
    const bad = await runCli(["arm", "--request", JSON.stringify({ ...base, relay: "switchboard" })], operator(env));
    expect(bad.stderr).toContain("relays are fixed");
  });

  it("holds a desk to its own watches: arm, cc, status, refresh, cancel and list", async () => {
    const { env } = await cliSetup();
    const secret = { ...base, condition: "curl -s https://internal.example/private-check", id: "hw-mine02", message: "Private steps for EA." };
    await expect(runCli(["arm", "--request", JSON.stringify(secret)], { ...env, RATKING_NAME: "switchboard/ea" })).resolves.toMatchObject({ code: 0 });
    const other = { ...env, RATKING_NAME: "other/desk" };
    const peonsOnly = { ...env, PEONS_DESK: "other/desk" };
    const attempts = [
      [["arm", "--request", JSON.stringify({ ...base, id: "hw-cli03" })], other],
      [["arm", "--request", JSON.stringify({ ...base, cc: ["switchboard"], id: "hw-cli04", owner: "other/desk" })], other],
      [["status", "hw-mine02"], other],
      [["refresh", "hw-mine02"], other],
      [["cancel", "hw-mine02"], other],
      [["cancel", "hw-mine02"], peonsOnly],
    ] as const;
    const refusals = await Promise.all(attempts.map(async ([args, who]) => await runCli(args, who)));
    for (const refused of refusals) {
      expect(refused.code).toBe(65);
      expect(refused.stderr).toMatch(/may not/u);
    }
    const listed = await runCli(["list", "--json"], other);
    const listing: unknown = JSON.parse(listed.stdout);
    expect(listing).toEqual({ others: [{ id: "hw-mine02", label: "Sweep due", next: null, owner: "switchboard/ea" }], watches: [] });
    expect(listed.stdout).not.toContain("private-check");
    const privileged = await runCli(["list", "--json"], { ...env, RATKING_NAME: "switchboard" });
    expect(privileged.stdout).toContain("private-check");
    await expect(runCli(["refresh", "hw-mine02"], { ...env, RATKING_NAME: "switchboard/ea" })).resolves.toMatchObject({ code: 0 });
    await expect(runCli(["cancel", "hw-mine02"], { ...env, PEONS_DESK: "switchboard/ea" })).resolves.toMatchObject({ code: 0 });
  });

  it("a SIGTERM while cancel waits for a tick leaves no flock behind and changes nothing", async () => {
    const { env } = await cliSetup();
    await expect(runCli(["arm", "--request", JSON.stringify({ ...base, id: "hw-sigc01" })], operator(env))).resolves.toMatchObject({ code: 0 });
    const lockPath = nodePath.join(env.HOSTWATCH_ROOT, "hw-sigc01", "lock");
    const lock = flockLock(FLOCK);
    const holding = await lock(lockPath, 0);
    expect(holding).not.toBeNull();
    const child = spawn(process.execPath, [cli, "cancel", "hw-sigc01"], { env: cliEnv(operator(env)), stdio: "ignore" });
    await sleep(700);
    child.kill("SIGTERM");
    expect(await exited(child)).toMatchObject({ signal: "SIGTERM" });
    // No orphaned `flock -w` may be left waiting for the lock.
    const waiting = await execLive(["pgrep", "-f", `flock -w [0-9]+ -E 75 ${lockPath}`]);
    expect(waiting.stdout).toBe("");
    await holding?.release();
    await sleep(300);
    const probe = await lock(lockPath, 0);
    expect(probe).not.toBeNull();
    await probe?.release();
    const state: unknown = JSON.parse(await readFile(nodePath.join(env.HOSTWATCH_ROOT, "hw-sigc01", "state.json"), "utf-8"));
    expect(state).toMatchObject({ status: "active" });
  });

  /** Arm a watch, start a tick whose check waits until the test signals it, and return when the check is running. */
  const midCheck = async (env: Awaited<ReturnType<typeof cliSetup>>["env"], id: string, extra: Partial<ArmRequest>) => {
    const condition = "if [ -f \"$HOSTWATCH_STATE_DIR/slow\" ]; then touch \"$HOSTWATCH_STATE_DIR/started\"; sleep 60; fi; exit \"$(cat \"$HOSTWATCH_STATE_DIR/code\" 2>/dev/null || echo 0)\"";
    await expect(runCli(["arm", "--request", JSON.stringify({ ...base, checkTimeoutSeconds: 120, condition, first: "afterInterval", id, to: ["switchboard"], ...extra })], operator(env))).resolves.toMatchObject({ code: 0 });
    const dir = nodePath.join(env.HOSTWATCH_ROOT, id);
    const folder = nodePath.join(dir, "condition");
    const slowTick = async () => {
      await writeFile(nodePath.join(folder, "slow"), "");
      const child = spawn(process.execPath, [cli, "run", id], { env: cliEnv(env), stdio: "ignore" });
      await vi.waitUntil(async () => await exists(nodePath.join(folder, "started")), { interval: 50, timeout: 5000 });
      await rm(nodePath.join(folder, "started"));
      await rm(nodePath.join(folder, "slow"));
      return child;
    };
    return { dir, slowTick };
  };

  it("a SIGTERM mid-check on a failure watch saves nothing and sends no false alert", async () => {
    const { env, sent } = await cliSetup();
    const { dir, slowTick } = await midCheck(env, "hw-sigf01", { fire: "failure" });
    const child = await slowTick();
    child.kill("SIGTERM");
    expect(await exited(child)).toMatchObject({ signal: "SIGTERM" });
    const saved: unknown = JSON.parse(await readFile(nodePath.join(dir, "state.json"), "utf-8"));
    expect(saved).toMatchObject({ lastCheck: null, pending: null, ticks: 0 });
    const checkedTick = await runCli(["run", "hw-sigf01"], env);
    expect(checkedTick.stdout).toContain("checked");
    expect(await mails(sent)).toEqual([]);
  }, 20_000);

  it("a SIGTERM mid-check keeps a dedupe watch's last outcome, so it doesn't fire twice", async () => {
    const { env, sent } = await cliSetup();
    const { dir, slowTick } = await midCheck(env, "hw-sigd01", {});
    const firedTick = await runCli(["run", "hw-sigd01"], env);
    expect(firedTick.stdout).toContain("fired");
    const child = await slowTick();
    child.kill("SIGTERM");
    expect(await exited(child)).toMatchObject({ signal: "SIGTERM" });
    const saved: unknown = JSON.parse(await readFile(nodePath.join(dir, "state.json"), "utf-8"));
    expect(saved).toMatchObject({ fires: 1, lastOutcome: "match" });
    const checkedTick = await runCli(["run", "hw-sigd01"], env);
    expect(checkedTick.stdout).toContain("checked");
    expect(await mails(sent)).toHaveLength(1);
  }, 20_000);

  it("a second SIGTERM in the grace window still stops the check before the runner dies", async () => {
    const { env } = await cliSetup();
    const condition = "trap '' TERM; sleep 60 & echo $! > \"$HOSTWATCH_STATE_DIR/sleep.pid\"; wait";
    await expect(runCli(["arm", "--request", JSON.stringify({ ...base, checkTimeoutSeconds: 120, condition, id: "hw-sigt02" })], operator(env))).resolves.toMatchObject({ code: 0 });
    const dir = nodePath.join(env.HOSTWATCH_ROOT, "hw-sigt02", "condition");
    const child = spawn(process.execPath, [cli, "run", "hw-sigt02"], { env: cliEnv(env), stdio: "ignore" });
    await vi.waitUntil(async () => await exists(nodePath.join(dir, "sleep.pid")), { interval: 50, timeout: 5000 });
    const pidText = await readFile(nodePath.join(dir, "sleep.pid"), "utf-8");
    child.kill("SIGTERM");
    await sleep(200);
    child.kill("SIGTERM");
    expect(await exited(child)).toMatchObject({ signal: "SIGTERM" });
    expect(await alive(Number(pidText.trim()))).toBe(false);
  }, 20_000);

  it("a SIGTERM during a tick kills the check's process group before the lock goes, even one that ignores SIGTERM", async () => {
    const { env } = await cliSetup();
    const condition = "trap '' TERM; sleep 60 & echo $! > \"$HOSTWATCH_STATE_DIR/sleep.pid\"; wait";
    await expect(runCli(["arm", "--request", JSON.stringify({ ...base, checkTimeoutSeconds: 120, condition, id: "hw-sigr01" })], operator(env))).resolves.toMatchObject({ code: 0 });
    const dir = nodePath.join(env.HOSTWATCH_ROOT, "hw-sigr01", "condition");
    const child = spawn(process.execPath, [cli, "run", "hw-sigr01"], { env: cliEnv(env), stdio: "ignore" });
    await vi.waitUntil(async () => await exists(nodePath.join(dir, "sleep.pid")), { interval: 50, timeout: 5000 });
    const pidText = await readFile(nodePath.join(dir, "sleep.pid"), "utf-8");
    const pid = Number(pidText.trim());
    child.kill("SIGTERM");
    expect(await exited(child)).toMatchObject({ signal: "SIGTERM" });
    expect(await alive(pid)).toBe(false);
    const probe = await flockLock(FLOCK)(nodePath.join(env.HOSTWATCH_ROOT, "hw-sigr01", "lock"), 0);
    expect(probe).not.toBeNull();
    await probe?.release();
  }, 20_000);
});

const SWEEP: MovableUntil["definition"] = { command: "python3 -I desk-sweep.py", cwd: "/home/u/staff", immediate: false, instruction: "Run the desk sweep.", quickRef: "Desk sweep" };
const sweepReceipt = (over: Partial<MovableUntil["receipt"]> = {}): MovableUntil["receipt"] => ({ deliveries: 3, deliveryPending: false, expiresAt: "2026-12-07T12:00:00.000Z", id: "3487ad39", intervalMs: 600_000, kind: "recurring", label: "desk sweep", status: "running", wake: "agent", ...over });
const movable = (over: Partial<MovableUntil["receipt"]> = {}): MovableUntil => ({ definition: SWEEP, receipt: sweepReceipt(over), sessionId: "session-ea" });

describe("requestFromUntil", () => {
  it("maps a recurring pi-until gate to a repeat that mails every passing tick", () => {
    expect(requestFromUntil(movable(), "switchboard/ea", T0, "/home/u/session")).toMatchObject({
      condition: "python3 -I desk-sweep.py", cwd: "/home/u/staff", dedupe: false, first: "afterInterval", intervalSeconds: 600, kind: "repeat",
      message: "Run the desk sweep.", owner: "switchboard/ea", quiet: false, source: { fromUntil: "3487ad39", session: "session-ea" }, summary: "Desk sweep", to: ["switchboard/ea"],
    });
  });
  it("maps an until watch to once, a notify wake to quiet, and rounds an odd interval up", () => {
    expect(requestFromUntil(movable({ expiresAt: undefined, intervalMs: 900_000 + 1, kind: "until", wake: "notify" }), "switchboard/ea", T0, "/home/u/session")).toMatchObject({ dedupe: true, first: "now", intervalSeconds: 1200, kind: "once", quiet: true, timeoutSeconds: undefined });
  });
  it("carries the remaining expiry, or replaces it with an explicit timeout", () => {
    expect(requestFromUntil(movable(), "switchboard/ea", T0, "/home/u/session", 2_592_000)).toMatchObject({ timeoutSeconds: 2_592_000 });
  });
  it("resolves an omitted or relative cwd against the session's cwd, as pi-until does", () => {
    const at = (cwd?: string) => requestFromUntil({ ...movable(), definition: { ...SWEEP, cwd } }, "switchboard/ea", T0, "/home/u/session");
    expect(at()).toMatchObject({ cwd: "/home/u/session" });
    expect(at("staff")).toMatchObject({ cwd: "/home/u/session/staff" });
    expect(at("/abs/staff")).toMatchObject({ cwd: "/abs/staff" });
    expect(at("~")).toMatchObject({ cwd: homedir() });
    expect(at("~/staff")).toMatchObject({ cwd: nodePath.join(homedir(), "staff") });
    expect(requestFromUntil({ ...movable(), definition: { ...SWEEP, command: undefined, cwd: undefined } }, "switchboard/ea", T0, "/home/u/session")).toMatchObject({ cwd: undefined });
  });
  it("falls back to the label when quickRef is empty", () => {
    expect(requestFromUntil({ ...movable(), definition: { ...SWEEP, quickRef: "" } }, "switchboard/ea", T0, "/")).toMatchObject({ summary: "desk sweep" });
  });
  it("refuses an interval over a day instead of running it daily", () => {
    const refused = requestFromUntil(movable({ intervalMs: 172_800_000 }), "x/y", T0, "/");
    expect("reason" in refused ? refused.reason : "").toContain("over a day");
  });
  it("refuses a pending wake or a short interval", () => {
    expect(requestFromUntil(movable({ deliveryPending: true }), "x/y", T0, "/")).toHaveProperty("reason");
    expect(requestFromUntil(movable({ intervalMs: 30_000 }), "x/y", T0, "/")).toHaveProperty("reason");
  });
});

const outcome = (details: unknown) => ({ isError: false, result: { content: [], details } });

/** The host_watch tool wired to the real pi-until reader, with Pi's real executeTool outcome shape. */
const realTool = async (self: string, receipt = sweepReceipt(), options: { readonly armFails?: boolean; readonly hostname?: string } = {}) => {
  const f = await fake();
  const host: Host = options.armFails === true ? { ...f.host, exec: async (argv, opts) => (argv.includes("enable") ? fail(1) : await f.host.exec(argv, opts)) } : f.host;
  const executeTool = vi.fn<UntilContext["executeTool"]>().mockImplementation(async (_name, args) => {
    await Promise.resolve();
    return args.action === "cancel" ? outcome({ ...receipt, status: "cancelled" }) : outcome({ watches: [{ ...receipt, quickRef: undefined }] });
  });
  const reader = makeUntilReader(() => T0);
  reader.observe({ details: receipt, input: { action: "repeat", condition: SWEEP.command, cwd: SWEEP.cwd, instruction: SWEEP.instruction, quickRef: SWEEP.quickRef }, toolName: "until" });
  const until: UntilPort = reader.port({ appendEntry: () => {}, executeTool, sessionManager: { getBranch: () => [], getSessionId: () => "session-ea" } });
  return { executeTool, f, run: makeHostWatchTool({ cwd: "/home/u/session", host: { ...host, hostname: options.hostname ?? host.hostname }, self: Effect.succeed(self), until }) };
};

describe("host_watch tool", () => {
  it.each(["LOCALHOST", "127.0.0.1", "::1", "u@::1", "WORKER", "Worker.Example", "u@worker"])("stores %s as a local check, including retries", async (destination) => {
    const f = await fake();
    const host = { ...f.host, hostname: "worker.example", username: "u" };
    const request = { ...base, condition: "true", host: destination, id: "hw-local" };
    const armed = await arm(host, request, OP);
    expect(armed.localNote).toContain("runs locally");
    expect(await arm(host, request, OP)).toMatchObject({ created: false, localNote: armed.localNote });
    const shown = await status(host, request.id, OP);
    expect(shown.definition).not.toHaveProperty("host");
    expect(isDefinition(shown.definition)).toBe(true);
    await run(host, request.id);
    expect(flag(sendsIn(f)[0] ?? [], "--body")).toContain("on worker at ");
    expect(f.calls.some(([cmd]) => cmd === "bash")).toBe(true);
  });

  it("refuses a remote IPv6 loopback that older runners cannot read", async () => {
    const f = await fake();
    const request = { ...base, condition: "true", host: "other@::1" };
    await expect(arm(f.host, request, OP)).rejects.toThrow(/ssh destination/u);
    expect(isDefinition({ ...def({ condition: "true" }), host: request.host })).toBe(false);
  });

  it.each(["worker.example.com", "worker2", "other@worker", "U@localhost"])("keeps ssh for %s", async (destination) => {
    const f = await fake();
    const host = { ...f.host, hostname: "worker", username: "u" };
    const armed = await arm(host, { ...base, condition: "true", host: destination }, OP);
    expect(isDefinition(armed.definition)).toBe(true);
    expect(armed.definition.host).toBe(destination);
    expect(armed.localNote).toBeUndefined();
  });

  it("preserves output dedupe through Pi and CLI retries and distinguishes the default", async () => {
    const t = await realTool(base.owner);
    const raw = { ...base, condition: "c", dedupeOn: "output", id: "hw-output" };
    const result = await Effect.runPromise(t.run({ ...raw, action: "arm" }));
    expect(result.isError).not.toBe(true);
    const request = armRequestFrom(raw);
    expect(await arm(t.f.host, request, OP)).toMatchObject({ created: false, definition: { dedupeOn: "output" } });
    await expect(arm(t.f.host, { ...request, dedupeOn: undefined }, OP)).rejects.toThrow(/different definition/u);
  });

  it("explains local execution in Pi", async () => {
    const t = await realTool(base.owner, sweepReceipt(), { hostname: "worker.example" });
    const out = await Effect.runPromise(t.run({ ...base, action: "arm", condition: "true", host: "worker.example" }));
    expect(out.text).toContain("runs locally");
    expect(out.text).toContain("timer on worker;");
  });
  it("names host_watch, not watch_arm, when a move is refused", async () => {
    const t = await realTool("switchboard/ea");
    const out = await Effect.runPromise(t.run({ action: "arm", fromUntil: "nope" }));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("called host_watch with fromUntil");
    expect(out.text).not.toContain("watch_arm");
    expect(out.text).not.toContain("unfired");
  });

  it("moves a watch known only from the reload journal, whose optional keys are present but undefined", async () => {
    const f = await fake();
    const receipt = sweepReceipt();
    const journal = {
      customType: "pi-until-suspended",
      data: { sessionId: "session-ea", v: 3, watches: [{ definition: { first: undefined, gate: { checkTimeoutMs: undefined, command: SWEEP.command, cwd: undefined }, snapshot: { contextRefs: [], instruction: "Run the desk sweep.", quickRef: "" } }, facts: { id: receipt.id } }] },
      type: "custom",
    };
    const executeTool = vi.fn<UntilContext["executeTool"]>().mockImplementation(async (_name, args) => {
      await Promise.resolve();
      return args.action === "cancel" ? outcome({ ...receipt, status: "cancelled" }) : outcome({ watches: [receipt] });
    });
    const until = makeUntilReader(() => T0).port({ appendEntry: () => {}, executeTool, sessionManager: { getBranch: () => [journal], getSessionId: () => "session-ea" } });
    const out = await Effect.runPromise(makeHostWatchTool({ cwd: "/home/u/session", host: f.host, self: Effect.succeed("switchboard/ea"), until })({ action: "arm", fromUntil: receipt.id }));
    expect(out.isError).toBe(false);
    const { watches: [entry] } = await list(f.host, OP);
    expect(entry?.definition).toMatchObject({ cwd: "/home/u/session", summary: "desk sweep" });
  });

  it("an interrupted cancel call cancels nothing later", async () => {
    const lock = flockLock(FLOCK);
    const f = await fake(lock);
    await arm(f.host, { ...base, id: "hw-intr01" }, desk("switchboard/ea"));
    const holding = await lock(nodePath.join(f.host.root, "hw-intr01", "lock"), 0);
    const tool = makeHostWatchTool({ cwd: "/", host: f.host, self: Effect.succeed("switchboard/ea"), until: { cancelIfRunning: () => Effect.succeed("settled"), movable: () => Effect.die("unused"), read: () => Effect.die("unused"), remember: () => Effect.void } });
    const controller = new AbortController();
    const call = Effect.runPromiseExit(tool({ action: "cancel", id: "hw-intr01" }), { signal: controller.signal });
    await sleep(200);
    controller.abort();
    await call;
    await holding?.release();
    await sleep(300);
    await expect(loadState(f.host, "hw-intr01")).resolves.toMatchObject({ status: "active" });
  });

  it("moves a recurring watch that already delivered and cancels its session copy", async () => {
    const t = await realTool("switchboard/ea");
    const out = await Effect.runPromise(t.run({ action: "arm", fromUntil: "3487ad39", timeoutSeconds: 2_592_000 }));
    expect(out).toMatchObject({ data: { migration: "cancelled" }, isError: false });
    expect(t.executeTool.mock.calls.map(([, args]) => args)).toContainEqual({ action: "cancel", id: "3487ad39" });
    const { watches: [entry] } = await list(t.f.host, OP);
    expect(entry?.definition).toMatchObject({ condition: "python3 -I desk-sweep.py", dedupe: false, owner: "switchboard/ea", source: { fromUntil: "3487ad39" } });
  });

  it("leaves the session copy alone when the arm fails or a wake is pending", async () => {
    const failing = await realTool("switchboard/ea", sweepReceipt(), { armFails: true });
    const out = await Effect.runPromise(failing.run({ action: "arm", fromUntil: "3487ad39" }));
    expect(out.isError).toBe(true);
    expect(failing.executeTool.mock.calls.map(([, args]) => args)).not.toContainEqual({ action: "cancel", id: "3487ad39" });
    const pending = await realTool("switchboard/ea", sweepReceipt({ deliveryPending: true }));
    const refused = await Effect.runPromise(pending.run({ action: "arm", fromUntil: "3487ad39" }));
    expect(refused.text).toContain("pending wake");
    expect(pending.executeTool.mock.calls.map(([, args]) => args)).not.toContainEqual({ action: "cancel", id: "3487ad39" });
  });

  it.each([
    { fire: "success", quiet: true, to: ["switchboard/ea"], warn: true },
    { fire: "failure", quiet: true, to: ["other/desk"], warn: true },
    { fire: "success", quiet: true, to: ["other/desk"], warn: false },
    { fire: "failure", quiet: false, to: ["switchboard/ea"], warn: false },
  ])("explains quiet delivery and warns only on quiet self-mail or failure alarms: %j", async ({ fire, quiet, to, warn }) => {
    const t = await realTool("switchboard/ea");
    const id = "hw-delivery";
    const armed = await Effect.runPromise(t.run({ action: "arm", condition: "true", fire, id, intervalSeconds: 120, message: "Check the service.", quiet, summary: "Check service", to }));
    expect(armed.isError, armed.text).toBe(false);
    const listing = await Effect.runPromise(t.run({ action: "list" }));
    const shown = await Effect.runPromise(t.run({ action: "status", id }));
    for (const result of [armed, listing, shown]) {expect(result.text.includes("quiet: doesn't wake the recipient")).toBe(quiet);}
    expect(armed.text.includes("next turn")).toBe(warn);
    expect(armed.text.includes("drop quiet")).toBe(warn);
    expect(listing.text).not.toContain("next turn");
    expect(shown.text).not.toContain("next turn");
  });

  it("shows quiet self-mail on a migrated notify receipt", async () => {
    const t = await realTool("switchboard/ea", sweepReceipt({ wake: "notify" }));
    const out = await Effect.runPromise(t.run({ action: "arm", fromUntil: "3487ad39" }));
    expect(out.text).toContain("quiet: doesn't wake the recipient");
    expect(out.text).toContain("next turn");
    expect(out.data).toMatchObject({ definition: { quiet: true } });
  });

  it("describes the wake consequence in the registered quiet parameter", async () => {
    const source = await readFile(new URL("../extensions/pi/index.ts", import.meta.url), "utf-8");
    expect(source).toMatch(/quiet: Type\.Optional\(Type\.Boolean\(\{ description: "[^"\n]*next turn[^"\n]*drop quiet/u);
  });

  it("arms as the session, refuses another owner, cc from a plain desk, and someone else's status", async () => {
    const t = await realTool("switchboard/ea");
    const armed = await Effect.runPromise(t.run({ action: "arm", condition: "true", fire: "failure", id: "hw-mine01", intervalSeconds: 86_400, message: "Page check failed.", summary: "Page check" }));
    expect(armed.isError).toBe(false);
    expect(await Effect.runPromise(t.run({ action: "arm", intervalSeconds: 86_400, message: "m", owner: "peons/desk", summary: "s" }))).toMatchObject({ data: { tag: "NotOwner" }, isError: true });
    expect(await Effect.runPromise(t.run({ action: "arm", cc: ["switchboard"], intervalSeconds: 86_400, message: "m", summary: "s" }))).toMatchObject({ data: { tag: "NotOwner" }, isError: true });
    const other = makeHostWatchTool({ cwd: "/", host: t.f.host, self: Effect.succeed("other/desk"), until: { cancelIfRunning: () => Effect.succeed("settled"), movable: () => Effect.die("unused"), read: () => Effect.die("unused"), remember: () => Effect.void } });
    expect(await Effect.runPromise(other({ action: "status", id: "hw-mine01" }))).toMatchObject({ data: { tag: "NotOwner" }, isError: true });
    expect(await Effect.runPromise(other({ action: "cancel", id: "hw-mine01" }))).toMatchObject({ data: { tag: "NotOwner" }, isError: true });
    await expect(Effect.runPromise(t.run({ action: "status", id: "hw-mine01" }))).resolves.toMatchObject({ isError: false });
  });

  it("lets peons/desk arm with cc for another owner, and cancel it", async () => {
    const t = await realTool("peons/desk");
    const armed = await Effect.runPromise(t.run({ action: "arm", cc: ["fleet/desk"], id: "hw-forea", intervalSeconds: 86_400, message: "m", owner: "switchboard/ea", summary: "s" }));
    expect(armed.isError).toBe(false);
    const done = await Effect.runPromise(t.run({ action: "cancel", id: "hw-forea" }));
    expect(done.text).toContain("cancelled");
  });
});
