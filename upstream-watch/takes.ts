// What desks took from upstream. Each worth-taking finding on a repo a desk owns becomes a TakeItem
// with a short stable id (hex-1, hex-2, …). Desks report back with `upstream-watch took`, and the
// page shows every item's status, who took it, when, and a link to load the result.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

export const STATUSES = ["open", "in-progress", "taken", "declined"] as const;
export type TakeStatus = (typeof STATUSES)[number];

export interface TakeEvent {
  readonly status: TakeStatus;
  readonly by: string;
  readonly at: string;
  readonly link?: string;
  readonly note?: string;
}

export interface TakeItem {
  readonly id: string;
  readonly repo: string;
  readonly sweepId: string;
  readonly desk: string;
  readonly title: string;
  readonly why: string;
  readonly createdAt: string;
  status: TakeStatus;
  by?: string;
  at?: string;
  link?: string;
  note?: string;
  history: TakeEvent[];
}

export interface Takes {
  version: 1;
  items: TakeItem[];
  /** Next number per repo short name, so ids never repeat. */
  counters: Record<string, number>;
}

export const emptyTakes = (): Takes => ({ counters: {}, items: [], version: 1 });

export const loadTakes = (path: string): Takes => {
  if (!existsSync(path)) {
    return emptyTakes();
  }
  const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
  const t = raw as Partial<Takes>;
  return { counters: t.counters ?? {}, items: t.items ?? [], version: 1 };
};

export const saveTakes = (path: string, takes: Takes) => {
  mkdirSync(nodePath.dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(takes, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
};

const shortOf = (repo: string) => (repo.split("/")[1] ?? repo).toLowerCase().replaceAll(/[^a-z0-9.-]/gu, "-");

/** Add items for one judged finding. Returns the new items (also appended to `takes`). */
export const addItems = (takes: Takes, input: { repo: string; sweepId: string; desk: string; at: string; items: readonly { title: string; why: string }[] }): TakeItem[] => {
  const short = shortOf(input.repo);
  const added: TakeItem[] = [];
  for (const it of input.items) {
    const n = (takes.counters[short] ?? 0) + 1;
    takes.counters[short] = n;
    const item: TakeItem = { createdAt: input.at, desk: input.desk, history: [], id: `${short}-${n}`, repo: input.repo, status: "open", sweepId: input.sweepId, title: it.title.slice(0, 200), why: it.why.slice(0, 400) };
    takes.items.push(item);
    added.push(item);
  }
  return added;
};

const SECRETISH = /token|secret|password|passwd|key|sig|signature|auth|credential|session|code/iu;

/** The stored form of a link: what URL parsing makes of it. */
export const normalizeLink = (raw: string) => new URL(raw).href;

/** A link a desk may attach: https, no credentials, no secret-looking query or fragment parameters. */
export const checkLink = (raw: string): string | null => {
  if (/[\s\u0000-\u001F\u007F]/u.test(raw)) {
    return "the link must not contain spaces or control characters";
  }
  if (raw.length > 2000) {
    return "the link is longer than 2000 characters";
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "the link is not a URL";
  }
  if (url.protocol !== "https:") {
    return "the link must be https";
  }
  if (url.username !== "" || url.password !== "") {
    return "the link must not carry a username or password";
  }
  for (const key of url.searchParams.keys()) {
    if (SECRETISH.test(key)) {
      return `the link carries a credential-looking query parameter (${key})`;
    }
  }
  if (url.hash.includes("=") && [...new URLSearchParams(url.hash.slice(1)).keys()].some((k) => SECRETISH.test(k))) {
    return "the link carries a credential-looking fragment";
  }
  return null;
};

export interface TookInput {
  readonly repo: string;
  readonly id: string;
  readonly status: string;
  readonly by: string;
  readonly at: string;
  readonly link?: string;
  readonly note?: string;
}

/** Validate a `took` record against the known items. Returns the reason it's refused, or null. */
export const checkTook = (takes: Takes, input: TookInput): string | null => {
  const item = takes.items.find((i) => i.id === input.id);
  if (item === undefined) {
    return `no item ${input.id}; run \`upstream-watch list\` to see the ids`;
  }
  if (item.repo !== input.repo) {
    return `item ${input.id} belongs to ${item.repo}, not ${input.repo}`;
  }
  if (!(STATUSES as readonly string[]).includes(input.status)) {
    return `status must be one of ${STATUSES.join(", ")}`;
  }
  if (!/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/u.test(input.by)) {
    return "--by must be a Rat King name like phone-apps/phone-apps-desk";
  }
  if (input.link !== undefined) {
    const bad = checkLink(input.link);
    if (bad !== null) {
      return bad;
    }
  }
  if (input.note !== undefined && input.note.length > 500) {
    return "--note must be at most 500 characters";
  }
  return null;
};

/** Apply a validated record. */
export const applyTook = (takes: Takes, input: TookInput) => {
  const item = takes.items.find((i) => i.id === input.id);
  if (item === undefined) {
    return;
  }
  const event: TakeEvent = { at: input.at, by: input.by, status: input.status as TakeStatus, ...(input.link === undefined ? {} : { link: normalizeLink(input.link) }), ...(input.note === undefined ? {} : { note: input.note }) };
  item.history.push(event);
  item.status = event.status;
  item.by = event.by;
  item.at = event.at;
  // Each record states the item's current link and note; a stale "load it" link must not survive
  // a move from taken to declined or open.
  if (event.link === undefined) {
    delete item.link;
  } else {
    item.link = event.link;
  }
  if (event.note === undefined) {
    delete item.note;
  } else {
    item.note = event.note;
  }
};

// ---------- the inbox: records made while a sweep holds the lock ----------
const parseTook = (raw: unknown): TookInput => {
  const o = raw as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k]) : undefined);
  const [repo, id, status, by, at] = ["repo", "id", "status", "by", "at"].map(str);
  if (repo === undefined || id === undefined || status === undefined || by === undefined || at === undefined) {
    throw new Error("missing repo, id, status, by or at");
  }
  const link = str("link");
  const note = str("note");
  return { at, by, id, repo, status, ...(link === undefined ? {} : { link }), ...(note === undefined ? {} : { note }) };
};

export const inboxDir = (state: string) => nodePath.join(state, "took-inbox");

export const queueTook = (state: string, input: TookInput) => {
  const dir = inboxDir(state);
  mkdirSync(dir, { recursive: true });
  const name = `${input.at.replaceAll(/[:.]/gu, "-")}-${process.pid}.json`;
  writeFileSync(nodePath.join(dir, `${name}.tmp`), JSON.stringify(input));
  renameSync(nodePath.join(dir, `${name}.tmp`), nodePath.join(dir, name));
};

/**
 * Apply queued records in order (caller holds the lock). Returns how many applied and refusals.
 * A file that won't parse is moved to took-inbox/bad/ and reported, so one bad file can't stop
 * every later sweep.
 */
export const drainInbox = (state: string, takes: Takes): { applied: number; refused: string[] } => {
  const dir = inboxDir(state);
  if (!existsSync(dir)) {
    return { applied: 0, refused: [] };
  }
  let applied = 0;
  const refused: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).toSorted()) {
    const path = nodePath.join(dir, file);
    let input: TookInput;
    try {
      input = parseTook(JSON.parse(readFileSync(path, "utf-8")));
    } catch (error) {
      mkdirSync(nodePath.join(dir, "bad"), { recursive: true });
      renameSync(path, nodePath.join(dir, "bad", file));
      refused.push(`${file}: unreadable, moved to took-inbox/bad (${String(error).slice(0, 120)})`);
      continue;
    }
    const bad = checkTook(takes, input);
    if (bad === null) {
      applyTook(takes, input);
      applied += 1;
    } else {
      refused.push(`${file}: ${bad}`);
    }
    rmSync(path, { force: true });
  }
  return { applied, refused };
};
