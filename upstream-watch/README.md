# Upstream watch

Once a day, with no agent session alive, we read what the watched GitHub orgs shipped, ask the owning desks to take what's worth taking, and keep one page on the Brain paper showing each item's status and a link to load the result: https://brain.joelclaw.com/upstream/

## What a sweep does

1. **Reads what moved** since each repo's bookmark (`evidence.ts`).
   - Commits by SHA compare. A rewind, rewrite or default-branch switch counts as movement and is judged from the new head. When GitHub can't compare (422 or 404), the sweep walks back from the new head by SHA.
   - Releases by id, every sweep.
   - Tags when the head moved or the stored tag list is incomplete.
   - GitHub access is read-only: a ShitRat app token, contents:read and metadata:read, held in memory only. Joel's `gh` token is never used.
   - A repo that can't be read keeps its bookmark and is listed on the page, marked "stuck since" after 3 failures in a row.
2. **Judges** each moved repo with one Opus 5.6 peon on Mischief (`research` route with a model override; `UPSTREAM_WATCH_MODEL` accepts `opus` by default or `sol` explicitly, and rejects other values).
   - The evidence marks upstream text as untrusted data between explicit markers, with its backtick fences defused.
   - The judge answers: what changed, what's worth taking (up to three concrete `takes`), and whether it affects something we run.
   - A judge that keeps failing gets 3 tries across sweeps. Then the repo moves on unjudged, flagged "stuck since …" on the page.
3. **Checkpoints.** Judged repos become pending items in `state.json` (`settle.ts`), so no later failure re-judges anything. Worth-taking findings on a repo a desk owns become take items if they touch something we run, or if the route has `ideas: true`. Each gets a stable id (`hex-1`, `hex-2`, …) in `takes.json`.
4. **Publishes** every sweep section not yet live, plus an Open list at the top, then checks for HTTP 200 with this render on it.
   - The page shows each take item's status (open, in progress, taken, declined), who reported it, when, and a load link.
   - A sweep where nothing moved adds no section; it updates the "last checked" line.
   - The sweep refuses to overwrite a page it didn't write.
5. **Delivers** (`mail.ts`, `verdict.ts`).
   - One note per owning desk. Items marked TAKE tell the desk it's expected to take them or decline, and give the exact `took` command to report back.
   - Notes are quiet. A desk wakes only when code decides so: `canWake` in `owners.json`, plus the judge's `breaksUs` flag, plus cited changed source files that really are in the diff.
   - Switchboard hears only about validated breaks and new repos, the latter a GitHub fact.
   - The signing desk reads `digest.json` and `takes.json` directly. The sweep lists its notes instead of mailing them, including notes queued by older sweeps.
   - Every value goes in `--flag=value` form, so text starting with `-` can't read as a flag.
6. **Settles.** A repo's bookmark moves only over items that are published with all required desk and Switchboard notices delivered. Anything undelivered stays queued and is retried next run without re-judging.

## Reporting what you took

On the host that runs the timer:

```sh
upstream-watch list --open                       # what's waiting, with ids
upstream-watch took anomalyco/hex hex-1 --status in-progress --by phone-apps/phone-apps-desk
upstream-watch took anomalyco/hex hex-1 --status taken --link https://<where to load it> --note "Jex build 42" --by phone-apps/phone-apps-desk
upstream-watch took anomalyco/hex hex-2 --status declined --note "not for Jex" --by phone-apps/phone-apps-desk
upstream-watch add anomalyco/hex --title "…" --why "…"   # an item found outside a sweep
```

- Statuses: `open`, `in-progress`, `taken`, `declined`. Links must be https, with no username, password or credential-looking query parameters.
- `--by` defaults to `RATKING_NAME`.
- Each record re-renders the page at once.
- No queue. `took` waits for the lock up to 4 hours (longer than any sweep) and says when it is waiting. If it still can't get the lock it prints NOT RECORDED and exits 75: run it again, or mail peons/desk.
- Text that starts with "-" goes in `--flag=value` form: `--note="- shipped"`.
- From another host, mail peons/desk the same fields and it records them.

## Exit codes (the sweep)

The table lives in `exits.ts`; a test checks the unit's `RestartPreventExitStatus` against it.

| Code | Meaning | Restarts? | Kind |
| --- | --- | --- | --- |
| 0 | ok | | |
| 1 | crashed before the checkpoint; nothing saved | yes | |
| 2 | page not verified; judged work is queued and the retry republishes it | yes | partial |
| 4 | a desk note failed for a transient reason; it stays queued | no | partial |
| 5 | some repos unreadable; their bookmarks stay, tomorrow retries | no | partial |
| 6 | ALARM: every repo unreadable (GitHub or token outage) | no | |
| 7 | repos moved but none could be judged; tomorrow retries | no | partial |
| 75 | another writer holds the lock (counts as success) | no | |
| 78 | mail signer missing or keyless, attempted self-mail, or the page isn't ours | no | config |

- **Restarts:** only 1 and 2, at most 3 times in 6 hours. Unreadable repos and judge failures wait for tomorrow, so a bad repo can't stack duplicate sections. A retry after code 2 writes into the same unpublished section rather than adding one.
- **When several apply:** 6 beats 78 beats 2 beats 5 beats 7 beats 4, so a missing signer never hides an outage. The log lists every outcome.
- **"Stuck since" counters** rise at most once per 12 hours, so retries and manual re-runs can't use up the 3 tries.

## Files

| File | What |
| --- | --- |
| `watchlist.json` | Orgs and repos to watch. One line adds Pi's upstream, Effect, Alchemy or XState. |
| `owners.json` | Which desk hears about which repo; `canWake` marks repos we run. |
| `ecosystem.md` | What the fleet runs, for the judge. |
| `sweep.ts` | The sweep. `--only`, `--held`, `--lookback-days`; `--no-mail` or `--no-publish` is a dry run (no mail, no live page, nothing saved; the page renders into the sweep dir). |
| `cli.ts`, `upstream-watch` | The `took`, `list`, `add`, `backfill` CLI and its wrapper. |
| `evidence.ts`, `verdict.ts`, `settle.ts`, `takes.ts`, `mail.ts`, `lock.ts`, `publish.ts`, `page.ts`, `github.ts`, `peons.ts` | Reading, decisions, the delivery queue, take items, mail, the lock, publishing, the page, GitHub, the headless peons client. Tests: `test/upstream-watch.test.ts`. |
| `systemd/` | The user service (in `fleet-workers.slice`, its own cgroup) and its daily 07:30 Pacific timer. |
| `install.sh` | Links the units and the CLI and points them at a peons checkout. |

## Run and operate

- Install, or re-point after landing: `~/Code/joelhooks/peons/upstream-watch/install.sh`
- Run now: `systemctl --user start upstream-watch.service`
- Logs: `~/.local/state/upstream-watch/sweep.log`, plus `journalctl --user -u upstream-watch.service`.
- Receipts: `~/.local/state/upstream-watch/sweeps/<id>/receipt.json`
- Hold a desk's mail once (it was told by hand): `["owner/repo", ...]` in `~/.local/state/upstream-watch/held-once.json`.
- **One writer at a time.** The sweep and the CLI flock `sweep.flock` on their own file descriptor (`lock.ts`), so the kernel drops the lock when the process dies.
  - Never `sweep.lock`: 1cd4ea6's sweep treats that file as a pid file, and an empty one silences it for good.
  - The new code respects a running 1cd4ea6 sweep, and clears an empty `sweep.lock`.
- **Writes to takes.json** happen only under the lock, and every one re-renders the page: `took`, `add`, `backfill` (when it adds), and the sweep (which publishes the items it creates).

Mischief calls and desk mail are signed `peons/desk` (`PEONS_DESK`).
