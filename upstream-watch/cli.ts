// upstream-watch: record what desks took from upstream, and list what's open.
//
//   upstream-watch took <owner/repo> <id> --status taken|declined|in-progress|open [--link https://…] [--note "…"] [--by <desk>]
//   upstream-watch list [--open] [--repo <owner/repo>]
//   upstream-watch add <owner/repo> --title "…" [--why "…"] [--desk <desk>]       (an item found outside a sweep)
//   upstream-watch backfill                                                       (items for findings already on the page)
//
// Text starting with "-" goes in --flag=value form: --note="- shipped".
//
// Writes go under the sweep's lock (lock.ts). Whoever holds the lock first applies records queued in
// took-inbox/. `took` waits up to a minute for another CLI; if a sweep holds the lock longer, the
// record is queued and the sweep applies it before it lets go. A change re-renders the page at once.
// Exit codes: 0 ok (or queued) · 2 saved but the page didn't verify · 64 refused · 75 lock busy (add/backfill).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { parseArgs } from "node:util";

import { acquireLock, releaseLock } from "./lock.ts";
import { RATKING_NAME } from "./mail.ts";
import type { RepoEntry } from "./page.ts";
import { normalizeDigest, publish, renderFrom } from "./publish.ts";
import { migrate } from "./settle.ts";
import { addItems, applyTook, checkTook, drainInbox, loadTakes, queueTook, saveTakes } from "./takes.ts";
import type { Takes, TookInput } from "./takes.ts";

const HERE = import.meta.dirname;
const STATE = process.env.UPSTREAM_WATCH_STATE ?? nodePath.join(homedir(), ".local", "state", "upstream-watch");
const TAKES = nodePath.join(STATE, "takes.json");
const TOOK_WAIT_SECONDS = Number(process.env.UPSTREAM_WATCH_TOOK_WAIT ?? "60");
const readJson = (path: string): unknown => (existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : null);
const say = (line: string) => {
  process.stdout.write(`${line}\n`);
};
const fail = (line: string, code = 64): never => {
  process.stderr.write(`upstream-watch: ${line}\n`);
  process.exit(code);
};

const parsed = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        by: { type: "string" },
        desk: { type: "string" },
        link: { type: "string" },
        note: { type: "string" },
        open: { default: false, type: "boolean" },
        repo: { type: "string" },
        status: { type: "string" },
        title: { type: "string" },
        why: { type: "string" },
      },
    });
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}. For text starting with "-", use the --flag=value form, like --note="- shipped".`);
  }
})();
const { positionals, values } = parsed;
const [command, ...rest] = positionals;

/** Re-render the page from saved state; the sweep's own state is read, never written. */
const rerender = async (reason: string, takes: Takes): Promise<number> => {
  const watch = (readJson(nodePath.join(HERE, "watchlist.json")) ?? { orgs: [], repos: [] }) as { orgs: string[]; repos: string[] };
  const checkedId = `${reason}-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}`;
  const html = renderFrom({ checkedId, digest: normalizeDigest(readJson(nodePath.join(STATE, "digest.json"))), sources: [...watch.orgs, ...watch.repos], state: migrate(readJson(nodePath.join(STATE, "state.json"))), takes });
  const result = await publish(html, checkedId, (...parts) => {
    process.stderr.write(`${parts.map(String).join(" ")}\n`);
  });
  say(`page https://brain.joelclaw.com/upstream/: ${result === "ok" ? "updated, HTTP 200" : result}`);
  return result === "ok" ? 0 : 2;
};

/** Run `f` under the lock with the inbox applied first. -1 when the lock stayed busy. */
const withLock = async (waitSeconds: number, f: (takes: Takes) => Promise<number>): Promise<number> => {
  mkdirSync(STATE, { recursive: true });
  const lock = acquireLock(STATE, waitSeconds);
  if (!lock.held) {
    return -1;
  }
  try {
    const takes = loadTakes(TAKES);
    const drained = drainInbox(STATE, takes);
    if (drained.applied > 0) {
      say(`applied ${drained.applied} queued record(s) first`);
    }
    for (const why of drained.refused) {
      process.stderr.write(`upstream-watch: queued record refused: ${why}\n`);
    }
    if (drained.applied > 0 || drained.refused.length > 0) {
      saveTakes(TAKES, takes);
    }
    return await f(takes);
  } finally {
    releaseLock(lock);
  }
};

const took = async () => {
  const [repo, id] = rest;
  if (repo === undefined || id === undefined || values.status === undefined) {
    return fail("usage: upstream-watch took <owner/repo> <id> --status taken|declined|in-progress|open [--link https://…] [--note \"…\"] [--by <desk>]");
  }
  const by = values.by ?? process.env.UPSTREAM_WATCH_BY ?? process.env.RATKING_NAME ?? "";
  const input: TookInput = { at: new Date().toISOString(), by, id, repo, status: values.status, ...(values.link === undefined ? {} : { link: values.link }), ...(values.note === undefined ? {} : { note: values.note }) };
  const bad = checkTook(loadTakes(TAKES), input);
  if (bad !== null) {
    return fail(bad);
  }
  const code = await withLock(TOOK_WAIT_SECONDS, async (takes) => {
    const again = checkTook(takes, input);
    if (again !== null) {
      return fail(again);
    }
    applyTook(takes, input);
    saveTakes(TAKES, takes);
    say(`recorded ${input.id} (${input.repo}) as ${input.status} by ${input.by}`);
    return await rerender("took", takes);
  });
  if (code === -1) {
    queueTook(STATE, input);
    say(`a sweep is running; queued ${input.id} as ${input.status}. The sweep records it and updates the page before it finishes.`);
    return 0;
  }
  return code;
};

const list = () => {
  const items = loadTakes(TAKES).items.filter((i) => (!values.open || i.status === "open" || i.status === "in-progress") && (values.repo === undefined || i.repo === values.repo));
  if (items.length === 0) {
    say("no items");
  }
  for (const i of items) {
    say(`${i.id}\t${i.status}\t${i.repo}\t${i.desk}\t${i.title}${i.link === undefined ? "" : `\t${i.link}`}`);
  }
  return 0;
};

interface Owners { routes: { match: string; desk: string }[] }
const routeOf = (owners: Owners, repo: string) => owners.routes.find((r) => (r.match.endsWith("*") ? repo.startsWith(r.match.slice(0, -1)) : repo === r.match));

const add = async () => {
  const [repo] = rest;
  const title = (values.title ?? "").trim();
  if (repo === undefined || title === "" || !/^[\w.-]+\/[\w.-]+$/u.test(repo)) {
    return fail('usage: upstream-watch add <owner/repo> --title "…" [--why "…"] [--desk <desk>]');
  }
  const desk = values.desk ?? routeOf(readJson(nodePath.join(HERE, "owners.json")) as Owners, repo)?.desk ?? "peons/desk";
  if (!RATKING_NAME.test(desk)) {
    return fail("--desk must be a Rat King name like phone-apps/phone-apps-desk");
  }
  const code = await withLock(0, async (takes) => {
    const [item] = addItems(takes, { at: new Date().toISOString(), desk, items: [{ title, why: values.why ?? "" }], repo, sweepId: "manual" });
    saveTakes(TAKES, takes);
    say(`added ${item?.id ?? "?"} for ${desk}`);
    return await rerender("add", takes);
  });
  return code === -1 ? fail("another writer holds the lock; try again when it finishes", 75) : code;
};

/** One item per worth-taking finding already on the page that has none yet. */
const backfill = async () => {
  const owners = readJson(nodePath.join(HERE, "owners.json")) as Owners;
  const code = await withLock(0, async (takes) => {
    let added = 0;
    for (const sweep of normalizeDigest(readJson(nodePath.join(STATE, "digest.json")))) {
      for (const r of sweep.repos as RepoEntry[]) {
        const route = routeOf(owners, r.repo);
        const already = takes.items.some((i) => i.repo === r.repo && i.sweepId === sweep.id);
        if (route === undefined || already || r.judged !== "peon" || r.takeScore < 2 || /^no\b/iu.test(r.affects.trim())) {
          continue;
        }
        const [item] = addItems(takes, { at: sweep.at, desk: route.desk, items: [{ title: r.take, why: r.headline }], repo: r.repo, sweepId: sweep.id });
        say(`added ${item?.id ?? "?"} ${r.repo} → ${route.desk}`);
        added += 1;
      }
    }
    saveTakes(TAKES, takes);
    say(`${added} item(s) added`);
    return added > 0 ? await rerender("backfill", takes) : 0;
  });
  return code === -1 ? fail("another writer holds the lock; try again when it finishes", 75) : code;
};

const commands: Record<string, () => number | Promise<number>> = { add, backfill, list, took };
const run = command === undefined ? undefined : commands[command];
if (run === undefined) {
  fail("commands: took, list, add, backfill (see the header of upstream-watch/cli.ts)");
} else {
  process.exitCode = await run();
}
