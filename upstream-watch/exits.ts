// The sweep's exit codes, which ones systemd restarts, and which wins when several apply.
//
// A restart re-runs the whole sweep 20 minutes later. That only helps when the work is queued and
// retrying can finish it: a crash before the checkpoint (nothing saved), or a page that didn't verify.
// Unreadable repos and judge failures are retried by tomorrow's sweep instead, so a bad repo or a
// GitHub outage can't stack duplicate sections on the page. Their "stuck since" counters advance at
// most once per 12 hours (settle.ts `trouble`), so a manual re-run can't burn the 3-try cap either.
// The unit's RestartPreventExitStatus must list every code here with restart: false (tested).

export interface ExitCode {
  readonly code: number;
  readonly name: string;
  readonly meaning: string;
  readonly restart: boolean;
  /** Config errors need a person; nothing retries them. */
  readonly config: boolean;
  /** Some work settled and the rest stays queued for the next sweep. */
  readonly partial: boolean;
}

export const EXITS = [
  { code: 0, config: false, meaning: "ok: everything read, judged, published and delivered", name: "ok", partial: false, restart: false },
  { code: 1, config: false, meaning: "crashed before the checkpoint: nothing saved, safe to rerun", name: "crash", partial: false, restart: true },
  { code: 2, config: false, meaning: "page not verified: judged work is queued, the retry republishes it", name: "unpublished", partial: true, restart: true },
  { code: 4, config: false, meaning: "a desk note failed for a transient reason: it stays queued for the next sweep", name: "mail-queued", partial: true, restart: false },
  { code: 5, config: false, meaning: "some repos were unreadable: their bookmarks stay, tomorrow retries them", name: "some-unreadable", partial: true, restart: false },
  { code: 6, config: false, meaning: "ALARM: every repo was unreadable (GitHub or token outage)", name: "all-unreadable", partial: false, restart: false },
  { code: 7, config: false, meaning: "repos moved but none could be judged: bookmarks stay, tomorrow retries", name: "none-judged", partial: true, restart: false },
  { code: 75, config: false, meaning: "another writer holds the lock (counts as success)", name: "lock-busy", partial: false, restart: false },
  { code: 78, config: true, meaning: "config error: mail signer missing or keyless, or the page isn't ours", name: "config", partial: true, restart: false },
] as const satisfies readonly ExitCode[];

export type ExitName = (typeof EXITS)[number]["name"];

export const codeOf = (name: ExitName): number => EXITS.find((e) => e.name === name)?.code ?? 1;

/**
 * Which outcome the exit code reports when several apply. An outage outranks a config error (a
 * missing signer must never hide that GitHub is down), a config error outranks partial reads, and
 * the rest follow by how much work was left undone. Every outcome is logged either way.
 */
export const PRECEDENCE: readonly ExitName[] = ["all-unreadable", "config", "unpublished", "some-unreadable", "none-judged", "mail-queued"];

export const pickExit = (outcomes: ReadonlySet<ExitName>): number => codeOf(PRECEDENCE.find((n) => outcomes.has(n)) ?? "ok");

/** The unit's RestartPreventExitStatus: every non-zero code that must not restart. */
export const restartPrevent = () => EXITS.filter((e) => e.code !== 0 && !e.restart).map((e) => e.code);
