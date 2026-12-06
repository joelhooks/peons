// The sweep's durable queue, and the rule for moving bookmarks (cursors).
//
// Reading and judging produce a PendingItem per repo per sweep. The item is saved before anything
// is published or mailed, so a retry never re-judges. Publishing, desk mail and the Switchboard
// notice each tick their own field on the item. A repo's cursor moves to an item's `next` only
// when that item and every earlier item for the repo are fully delivered. Quiet reads queue behind
// a repo's pending items so a cursor never jumps ahead of undelivered work.
import type { Cursor } from "./evidence.ts";
import type { RepoEntry, SweepEntry } from "./page.ts";

export type Step = "todo" | "done" | "none";

export interface PendingItem {
  readonly repo: string;
  readonly sweepId: string;
  readonly next: Cursor;
  /** null for a quiet read queued behind undelivered work. */
  readonly entry: RepoEntry | null;
  published: boolean;
  /** Owning-desk note. "none" = no desk, held, or not judged. */
  mail: Step;
  /** Switchboard notice: a validated break on a repo we run, or a new repo in a watched org. */
  switchboard: Step;
}

export interface Trouble {
  /** Failed sweeps in a row, counted at most once per TROUBLE_GAP_MS. */
  readonly count: number;
  readonly since: string;
  readonly why: string;
  /** When the count last went up. Absent on records written before it existed. */
  readonly last?: string;
}

/** A retry or a manual re-run within this window doesn't count as another failed sweep. */
export const TROUBLE_GAP_MS = 12 * 3_600_000;

export interface State {
  version: 2;
  repos: Record<string, Cursor>;
  pending: PendingItem[];
  /** Sweep sections saved but not yet on the live page. */
  unpublished: SweepEntry[];
  readTrouble: Record<string, Trouble>;
  judgeTrouble: Record<string, Trouble>;
  orgsSeen: string[];
  lastChecked?: { at: string; repos: number };
}

export const emptyState = (): State => ({ judgeTrouble: {}, orgsSeen: [], pending: [], readTrouble: {}, repos: {}, unpublished: [], version: 2 });

/** Accept v1 state ({ version: 1, repos, orgsSeen }) and v2. */
export const migrate = (raw: unknown): State => {
  if (typeof raw !== "object" || raw === null) {
    return emptyState();
  }
  const s = raw as Partial<State> & { version?: number };
  return { ...emptyState(), ...s, judgeTrouble: s.judgeTrouble ?? {}, orgsSeen: s.orgsSeen ?? [], pending: s.pending ?? [], readTrouble: s.readTrouble ?? {}, repos: s.repos ?? {}, unpublished: s.unpublished ?? [], version: 2 };
};

/** The cursor to read a repo from: just past its newest queued item, else its settled cursor. */
export const readCursorOf = (state: State, repo: string): Cursor | undefined => {
  const queued = state.pending.filter((p) => p.repo === repo).at(-1);
  return queued?.next ?? state.repos[repo];
};

export const hasPending = (state: State, repo: string) => state.pending.some((p) => p.repo === repo);

export const delivered = (item: PendingItem) => item.published && item.mail !== "todo" && item.switchboard !== "todo";

/** Bump or clear a trouble counter. */
export const trouble = (map: Record<string, Trouble>, repo: string, now: string, why: string | null): Record<string, Trouble> => {
  const next = { ...map };
  if (why === null) {
    Reflect.deleteProperty(next, repo);
    return next;
  }
  const old = map[repo];
  const lastAt = old?.last ?? old?.since;
  const counts = old === undefined || lastAt === undefined || Date.parse(now) - Date.parse(lastAt) >= TROUBLE_GAP_MS;
  next[repo] = { count: (old?.count ?? 0) + (counts ? 1 : 0), last: counts ? now : (old?.last ?? old?.since ?? now), since: old?.since ?? now, why };
  return next;
};

/** Move each repo's cursor over its leading delivered items; keep the rest queued, in order. */
export const settle = (state: State): State => {
  const repos = { ...state.repos };
  const blocked = new Set<string>();
  const pending: PendingItem[] = [];
  for (const item of state.pending) {
    if (!blocked.has(item.repo) && delivered(item)) {
      repos[item.repo] = item.next;
    } else {
      blocked.add(item.repo);
      pending.push(item);
    }
  }
  return { ...state, pending, repos };
};

/** Queue a quiet read behind a repo's undelivered work, folding into a trailing quiet marker. */
export const queueQuiet = (state: State, repo: string, next: Cursor, sweepId: string) => {
  const marker: PendingItem = { entry: null, mail: "none", next, published: true, repo, sweepId, switchboard: "none" };
  const last = state.pending.findLastIndex((p) => p.repo === repo);
  if (last !== -1 && state.pending[last]?.entry === null) {
    state.pending[last] = marker;
  } else {
    state.pending.push(marker);
  }
};

/**
 * Add a sweep's section. While an earlier section is still unpublished (its run's page didn't
 * verify and this is the retry, writing under the same id), fold into it instead of stacking a
 * second section:
 * - a repo the retry read again replaces its entry in place (one entry per repo; its queued items
 *   keep their own entries for mail);
 * - the unreadable list is this run's, since this run's reads are the latest word;
 * - notes are combined;
 * - a section left with no repos and nothing unreadable is dropped.
 */
export const addSection = (state: State, section: SweepEntry) => {
  const open = state.unpublished.at(-1);
  if (open === undefined || open.id !== section.id) {
    if (section.repos.length > 0 || (section.unreadable?.length ?? 0) > 0) {
      state.unpublished.push(section);
    }
    return;
  }
  const fresh = new Map(section.repos.map((r) => [r.repo, r]));
  const repos = [...open.repos.map((r) => fresh.get(r.repo) ?? r), ...section.repos.filter((r) => !open.repos.some((o) => o.repo === r.repo))];
  const notes = [...new Set([open.note, section.note].filter((n): n is string => n !== undefined && n !== ""))];
  const unreadable = section.unreadable ?? [];
  const { note: _dropped, ...rest } = open;
  const merged: SweepEntry = { ...rest, ...(notes.length > 0 ? { note: notes.join("; ") } : {}), reposChecked: section.reposChecked, repos, unreadable };
  if (repos.length === 0 && unreadable.length === 0) {
    state.unpublished.pop();
  } else {
    state.unpublished[state.unpublished.length - 1] = merged;
  }
};

/** The section id a sweep writes to: the open unpublished section's, if a retry, else its own. */
export const sectionIdFor = (state: State, sweepId: string) => state.unpublished.at(-1)?.id ?? sweepId;
