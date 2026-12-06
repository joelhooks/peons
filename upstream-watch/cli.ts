// upstream-watch: record what desks took from upstream, and list what's open.
//
//   upstream-watch took <owner/repo> <id> --status taken|declined|in-progress|open [--link https://…] [--note "…"] [--by <desk>]
//   upstream-watch list [--open] [--repo <owner/repo>]
//   upstream-watch add <owner/repo> --title "…" [--why "…"] [--desk <desk>]       (an item found outside a sweep)
//   upstream-watch backfill                                                       (items for findings already on the page)
//
// Writes go under the sweep's lock. If a sweep holds it, a `took` record is queued in the state dir
// and the sweep applies it when it finishes; nothing is lost. A change re-renders the page at once.
// Exit codes: 0 ok (or queued) · 2 saved but the page didn't verify · 64 refused · 75 lock busy (add/backfill).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { acquireLock, releaseLock } from "./lock.ts";
import type { RepoEntry } from "./page.ts";
import { normalizeDigest, publish, renderFrom } from "./publish.ts";
import { migrate } from "./settle.ts";
import { addItems, applyTook, checkTook, loadTakes, queueTook, saveTakes } from "./takes.ts";
import type { TookInput } from "./takes.ts";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const STATE = process.env.UPSTREAM_WATCH_STATE ?? nodePath.join(homedir(), ".local", "state", "upstream-watch");
const TAKES = nodePath.join(STATE, "takes.json");
const readJson = (path: string): unknown => (existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : null);
const say = (line: string) => {
  process.stdout.write(`${line}\n`);
};
const fail = (line: string, code = 64): never => {
  process.stderr.write(`upstream-watch: ${line}\n`);
  process.exit(code);
};

const { positionals, values } = parseArgs({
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
const [command, ...rest] = positionals;

/** Re-render the page from saved state; the sweep's own state is read, never written. */
const rerender = async (reason: string): Promise<number> => {
  const watch = (readJson(nodePath.join(HERE, "watchlist.json")) ?? { orgs: [], repos: [] }) as { orgs: string[]; repos: string[] };
  const checkedId = `${reason}-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}`;
  const html = renderFrom({ checkedId, digest: normalizeDigest(readJson(nodePath.join(STATE, "digest.json"))), sources: [...watch.orgs, ...watch.repos], state: migrate(readJson(nodePath.join(STATE, "state.json"))), takes: loadTakes(TAKES) });
  const result = await publish(html, checkedId, (...parts) => {
    process.stderr.write(`${parts.map(String).join(" ")}\n`);
  });
  say(`page https://brain.joelclaw.com/upstream/: ${result === "ok" ? "updated, HTTP 200" : result}`);
  return result === "ok" ? 0 : 2;
};

const withLock = async (f: () => Promise<number>): Promise<number> => {
  const lock = acquireLock(nodePath.join(STATE, "sweep.lock"));
  if (!lock.held) {
    return -1;
  }
  try {
    return await f();
  } finally {
    releaseLock(lock);
  }
};

const took = async () => {
  const [repo, id] = rest;
  if (repo === undefined || id === undefined || values.status === undefined) {
    fail("usage: upstream-watch took <owner/repo> <id> --status taken|declined|in-progress|open [--link https://…] [--note \"…\"] [--by <desk>]");
  }
  const by = values.by ?? process.env.UPSTREAM_WATCH_BY ?? process.env.RATKING_NAME ?? "";
  const input: TookInput = { at: new Date().toISOString(), by, id: id ?? "", repo: repo ?? "", status: values.status ?? "", ...(values.link === undefined ? {} : { link: values.link }), ...(values.note === undefined ? {} : { note: values.note }) };
  const bad = checkTook(loadTakes(TAKES), input);
  if (bad !== null) {
    fail(bad);
  }
  const code = await withLock(async () => {
    const takes = loadTakes(TAKES);
    const again = checkTook(takes, input);
    if (again !== null) {
      fail(again);
    }
    applyTook(takes, input);
    saveTakes(TAKES, takes);
    say(`recorded ${input.id} (${input.repo}) as ${input.status} by ${input.by}`);
    return await rerender("took");
  });
  if (code === -1) {
    queueTook(STATE, input);
    say(`a sweep is running; queued ${input.id} as ${input.status}. The sweep records it and updates the page when it finishes.`);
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

const add = async () => {
  const [repo] = rest;
  if (repo === undefined || values.title === undefined || !/^[\w.-]+\/[\w.-]+$/u.test(repo)) {
    fail('usage: upstream-watch add <owner/repo> --title "…" [--why "…"] [--desk <desk>]');
  }
  const owners = readJson(nodePath.join(HERE, "owners.json")) as { routes: { match: string; desk: string }[] };
  const route = owners.routes.find((r) => (r.match.endsWith("*") ? (repo ?? "").startsWith(r.match.slice(0, -1)) : repo === r.match));
  const desk = values.desk ?? route?.desk ?? "peons/desk";
  const code = await withLock(async () => {
    const takes = loadTakes(TAKES);
    const [item] = addItems(takes, { at: new Date().toISOString(), desk, items: [{ title: values.title ?? "", why: values.why ?? "" }], repo: repo ?? "", sweepId: "manual" });
    saveTakes(TAKES, takes);
    say(`added ${item?.id ?? "?"} for ${desk}`);
    return await rerender("add");
  });
  return code === -1 ? fail("a sweep holds the lock; try again when it finishes", 75) : code;
};

/** One item per worth-taking finding already on the page that has none yet. */
const backfill = async () => {
  const owners = readJson(nodePath.join(HERE, "owners.json")) as { routes: { match: string; desk: string }[] };
  const code = await withLock(async () => {
    const takes = loadTakes(TAKES);
    let added = 0;
    for (const sweep of normalizeDigest(readJson(nodePath.join(STATE, "digest.json")))) {
      for (const r of sweep.repos as RepoEntry[]) {
        const route = owners.routes.find((o) => (o.match.endsWith("*") ? r.repo.startsWith(o.match.slice(0, -1)) : r.repo === o.match));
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
    return added > 0 ? await rerender("backfill") : 0;
  });
  return code === -1 ? fail("a sweep holds the lock; try again when it finishes", 75) : code;
};

const commands: Record<string, () => number | Promise<number>> = { add, backfill, list, took };
const run = command === undefined ? undefined : commands[command];
if (run === undefined) {
  fail("commands: took, list, add, backfill (see the header of upstream-watch/cli.ts)");
} else {
  process.exitCode = await run();
}
