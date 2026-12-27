# A small coding job in a box

Use `peon_box` for a reproducible bug or a narrow change that one reader can check. Give it the failing case, the caller to exercise and the expected behavior. Skip jobs needing a live service, sign-in, secrets, private code, long builds or frequent decisions. Full boxes have open internet. Only `joelhooks/peons`, `joelhooks/mischief`, `joelhooks/rat-king` and `joelhooks/pi-muster` are allowed. Keep private data out of every message.

1. Pick a new `jobId` (1–23 lowercase letters, digits or hyphens, starting with a letter or digit). Replace the placeholders below with the pinned commit and returned turn IDs.

   ```js
   peon_box({action: "run", jobId: "clock", repo: "joelhooks/peons", base: "<40 hex digits>", brief: "Fix clock rollover. Reproduce at midnight in the real caller.", checks: ["pnpm test"]})
   peon_box({action: "result", jobId: "clock", turn: "<returned turn>"})
   peon_box({action: "send", jobId: "clock", text: "Cover the previous day too."})
   peon_box({action: "result", jobId: "clock", turn: "<new turn>"})
   ```

2. `run` defaults to `model: "opus"` and `memory: "4g"`; alternatives are `"sol"` and `"12g"`. Each turn aims for 15 minutes. The tool waits up to 20 seconds for the prompt response, then checks for that exact turn in progress. If a reply gets lost, check `result` and repeat the identical call. The same `send` text replays even a failed turn. Change the text for a new attempt. The worker supplies the turn ID: it guards against mix-ups, not a lying worker. Without `turn`, `result` shows the latest recorded delivery, which may be older than your request.
3. `result` needs the base locally. Pass `checkout` for a source checkout other than cwd and `lane` for a Muster rift-merge lane other than the job ID. A successful check saves `.peons/boxes/<jobId>/<head>-<first 12 SHA-256 digits>.bundle` under cwd and prints `packet_intake(...)`. Keep that file through landing. Read the diff and verify the worker's claims before landing. Green tests missed wrong fixes in two of five trial jobs.
4. After landing, call `peon_box({action: "close", jobId: "clock", landedHead: "<full commit on main>"})`. In `checkout` (default cwd), the tool checks that this commit contains the last delivered commit, then sends the box its own commit. Fetch missing history yourself. If the session copy is pending, repeat after nightly verification. For a lost close reply, repeat the exact call.
5. After a squash, rebase or unreadable delivery, verify the content landed and keep the bundle before using `discard: true` **instead of** `landedHead`. The same applies if only the box’s initial `refs/heads/main` blocks close (#1001). Inspect other refs or changed files with `send` first.

The tool appears after reload only for desks listed in `boxDesks` in `~/.config/peons/config.json`. This controls visibility, not authorization. First confirm the host has the public mirror and pinned commit, `full@2`, working archive replication and grants for `spawnPeon`, `promptPeon`, `inspectPeon`, `readPeonBundle` and `destroyPeon` on matching Worker and box service releases.
