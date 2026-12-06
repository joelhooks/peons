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
  readonly count: number;
  readonly since: string;
  readonly why: string;
}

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
  next[repo] = { count: (old?.count ?? 0) + 1, since: old?.since ?? now, why };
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
