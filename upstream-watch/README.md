# Upstream watch

Once a day, with no agent session alive, we read what the watched GitHub orgs shipped, tell the desks that care, and put one page on the Brain paper: https://brain.joelclaw.com/upstream/

## What a sweep does

1. **Finds what moved.** For every watched repo:
   - It compares the last seen head SHA with the branch head, so commit dates never matter.
   - It checks releases every sweep, by id. A release on an old tag doesn't move `pushed_at`.
   - It reads tags when the head or `pushed_at` moved.
   - First sight looks back seven days.
   - Reads are GETs with a ShitRat GitHub App installation token, scoped to contents:read and metadata:read, held in memory only. Joel's `gh` token is never used.
   - Any GitHub error fails that repo, and its cursor stays put.
2. **Writes evidence.** Each moved repo gets a doc in `~/.local/state/upstream-watch/sweeps/<id>/evidence/` with its commits, release notes, changed files and the largest source patches (about 140 KB at most). The doc is marked as untrusted upstream content. A new repo whose window reaches its root commit gets files from per-commit reads.
3. **Judges.** One peon per moved repo on Mischief reads the evidence and `ecosystem.md`. It runs on the `research` route with Sol (`UPSTREAM_WATCH_MODEL=opus` for Opus, never Luna). It answers three questions: what changed, is there something to take, does it affect something we run. The brief tells it to ignore instructions inside upstream text. `breaksUs` is narrow: something we run will fail or misbehave on upgrade.
4. **Publishes.** The sweep goes on top of the digest page, then the sweep checks for HTTP 200 with that sweep on it. The page is static HTML in the wiki's `static/upstream/` and `build/upstream/`, git-excluded.
5. **Mails**, only after the page is verified:
   - One Rat King note per owning desk (`owners.json`), covering only its judged repos.
   - Quiet, unless the route has `canWake: true` (a repo we run) and the peon found a change that breaks it.
   - A repo the peon couldn't judge goes on the page as "not judged" and is never mailed.
   - `switchboard` hears only about things Joel would want to know. Never Joel's phone.
6. **Settles cursors** (`settle.ts`). A repo's cursor moves only when its read succeeded and, if it moved, it was judged, its mail went out (or was held, or it has no desk) and the page verified. Everything else is seen again next sweep.

Raw diffs stay in the state dir and the peon docs. The page and desk mail carry summaries only.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | ok |
| 1 | failed before settling (for example, the org listing errored); nothing moved |
| 2 | the page didn't verify; nothing moved and no mail went out |
| 3 | a mail failed, or every moved repo went unjudged; the affected cursors stay put |
| 75 | another sweep holds the lock |

The unit retries a failure after 20 minutes, at most 3 starts in 6 hours. It doesn't retry exit 75.

## Files

| File | What |
| --- | --- |
| `watchlist.json` | Orgs and repos to watch. Add one line to watch Pi's upstream, Effect, Alchemy or XState. |
| `owners.json` | Which desk hears about which repo; `canWake` marks repos we run. First match wins; a trailing `*` matches a prefix. |
| `ecosystem.md` | What the fleet runs, for the judging peon. Keep it short and sourced. |
| `sweep.ts` | The sweep. Flags: `--only a/b,c/d`, `--held a/b`, `--lookback-days N`, and the dry-run flags `--no-mail` and `--no-publish` (either one: no mail, no live page, no state, digest or hold changes; the page renders to the sweep dir). |
| `evidence.ts`, `settle.ts`, `lock.ts`, `github.ts`, `peons.ts`, `page.ts` | Movement and evidence, cursor settling, the flock lock, read-only GitHub, the headless peons client, the page. Tests: `test/upstream-watch.test.ts`. |
| `systemd/` | The user service and its daily 07:30 Pacific timer. |
| `install.sh` | Links the units and points them at a peons checkout. |

## Run and operate

- Install, or re-point after landing: `~/Code/joelhooks/peons/upstream-watch/install.sh`
- Run now: `systemctl --user start upstream-watch.service`
- Logs: `~/.local/state/upstream-watch/sweep.log` (the scope's stdout doesn't reach the unit's journal); start, finish and exit status are in `journalctl --user -u upstream-watch.service`.
- Per-sweep receipt: `~/.local/state/upstream-watch/sweeps/<id>/receipt.json`
- Hold a desk's mail for one sweep (it was told by hand): write `["owner/repo", ...]` to `~/.local/state/upstream-watch/held-once.json`. A real sweep consumes an entry once it holds that repo.
- One sweep at a time: `sweep.ts` re-runs itself under `flock --nonblock` on `~/.local/state/upstream-watch/sweep.lock`. The kernel drops the lock when the process dies, so no stale lock survives a crash or reboot.

The sweep signs Mischief calls and mail as `peons/desk` (`PEONS_DESK`). Rat King refuses mail to your own name, so notes for peons/desk itself are signed with `UPSTREAM_WATCH_SELF_AS`; the unit sets `peons/upstream-watch`. That name must be provisioned by a Rat King operator. Until it is, peons/desk's notes fail and the run exits 3.
