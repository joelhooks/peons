// Which cursors may move after a sweep. A cursor moves only over work that was fully handled:
// read without error, and, if it moved, judged by a peon, mailed (or held, or unowned) and published.
// Anything else keeps the old cursor, so the next sweep sees the same work again.
import type { Cursor } from "./evidence.ts";

export type RepoOutcome =
  | { readonly kind: "error" }
  | { readonly kind: "quiet"; readonly next: Cursor }
  | { readonly kind: "moved"; readonly next: Cursor; readonly judged: boolean; readonly mailOk: boolean };

export interface SettleInput {
  readonly prior: Readonly<Record<string, Cursor>>;
  readonly outcomes: ReadonlyMap<string, RepoOutcome>;
  readonly published: boolean;
  /** --no-mail or --no-publish: never advance anything. */
  readonly dryRun: boolean;
}

export const settle = ({ dryRun, outcomes, prior, published }: SettleInput): Record<string, Cursor> => {
  if (dryRun || !published) {
    return { ...prior };
  }
  const next: Record<string, Cursor> = { ...prior };
  for (const [repo, outcome] of outcomes) {
    if (outcome.kind === "quiet" || (outcome.kind === "moved" && outcome.judged && outcome.mailOk)) {
      next[repo] = outcome.next;
    }
  }
  return next;
};
