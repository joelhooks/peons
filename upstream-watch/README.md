# Upstream watch

Once a day, with no agent session alive, we read what the watched GitHub orgs shipped, tell the desks that care, and put one page on the Brain paper: https://brain.joelclaw.com/upstream/

## What a sweep does

1. **Finds what moved.** For each watched repo it lists commits on the default branch, releases and new tags since that repo's cursor (first sight: the last seven days). Reads are GETs with a ShitRat GitHub App installation token, scoped to contents:read and metadata:read, held in memory only. Joel's `gh` token is never used.
2. **Writes evidence.** Each moved repo gets a doc with its commits, release notes, changed files and the largest source patches (about 140 KB at most), in `~/.local/state/upstream-watch/sweeps/<id>/evidence/`.
3. **Judges.** One peon per moved repo on Mischief (`research` route, Sol; set `UPSTREAM_WATCH_MODEL=opus` for Opus, never Luna) reads the evidence and `ecosystem.md`. It answers: what changed, is there something to take, does it affect something we run.
4. **Routes.** One Rat King note per owning desk (from `owners.json`), quiet unless a change may break what that desk runs. `switchboard` hears only about things Joel would want to know. Never Joel's phone.
5. **Publishes.** The sweep goes on top of the digest page (static HTML in the wiki's `static/upstream/` and `build/upstream/`, git-excluded) and is checked for HTTP 200 with that sweep on it.
6. **Advances cursors** in `~/.local/state/upstream-watch/state.json`.

Raw diffs stay in the state dir and the peon docs. The page and desk mail carry summaries only.

## Files

| File | What |
| --- | --- |
| `watchlist.json` | Orgs and repos to watch. Add one line to watch Pi's upstream, Effect, Alchemy or XState. |
| `owners.json` | Which desk hears about which repo. First match wins; a trailing `*` matches a prefix. |
| `ecosystem.md` | What the fleet runs, for the judging peon. Keep it short and sourced. |
| `sweep.ts` | The sweep. `--only a/b,c/d`, `--no-mail`, `--no-publish`, `--held a/b`, `--lookback-days N`. |
| `systemd/` | The user service and its daily 07:30 Pacific timer. |
| `install.sh` | Links the units and points them at a peons checkout. |

## Run and operate

- Install, or re-point after landing: `~/Code/joelhooks/peons/upstream-watch/install.sh`
- Run now: `systemctl --user start upstream-watch.service`
- Logs: `journalctl --user -u upstream-watch.service` and `~/.local/state/upstream-watch/sweep.log`
- Per-sweep receipt: `~/.local/state/upstream-watch/sweeps/<id>/receipt.json`
- Hold a desk's mail for one sweep (it was told by hand): write `["owner/repo", ...]` to `~/.local/state/upstream-watch/held-once.json`.

The sweep signs Mischief calls and mail as `peons/desk` (`PEONS_DESK`). Rat King refuses mail to your own name, so notes for peons/desk itself are signed with `UPSTREAM_WATCH_SELF_AS` (the unit sets `peons/upwatch`). A repo whose peon fails still goes on the page, marked unjudged. A sweep that can't verify the page exits 2, so the failed unit shows in `systemctl --user --failed`.
