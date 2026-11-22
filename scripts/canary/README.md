# Canary E

Run from the owning Muster desk on the machine that will keep the result bundle. The harness calls Mischief's full-tools `full@1` template with Opus, pins the checkout to `origin/main`, and does not push. It uses the same Muster `packetIntake` and `packetVerify` operations as the Pi tools. It never calls `packet_land`.

## Setup

Set these in the desk environment, not in the repo:

| Setting | What it points to |
| --- | --- |
| `CANARY_TASK` | Absolute path to the approved canary task brief. |
| `CANARY_REPO` | Absolute path to the result lane's source checkout, with current `origin/main` already fetched. |
| `CANARY_LANE` | Result lane in the owning rift-merge project. Use a lane for the box's commit, not a second writer on the harness lane. |
| `CANARY_MUSTER_ROOT` | Absolute path to the installed Pi Muster package, with its dependencies and `tsx` available. |
| `CANARY_STATE` | Existing private, local directory for run evidence. Keep it off custody shares. |
| `MISCHIEF_HOST` / `PEONS_IDENTITY_SECRET` | Normal Peons worker origin and caller identity. Peons' fleet defaults apply when unset. Use the caller approved for the box capabilities. |
| `MISCHIEF_BOX_URL` / `MISCHIEF_BOX_KEY` | Approved box-manager origin and injected bearer for export. Do not pass the key on argv or put it in the task. |

The owner bridge checks `MUSTER_PROJECT`, `PI_SESSION_ID`, and `HERDR_PANE_ID` against the project's desk row before it touches a packet. Do not synthesize those settings to run from a worker lane.

## Run

```sh
pnpm exec node scripts/canary/run.ts --dry-run
pnpm exec node scripts/canary/run.ts --live
```

- **Dry run:** set `CANARY_CUSTODY_OFF=1` only after the manager owner confirms custody is off and will stay off for the run. The export route is a POST that can write when custody is on. The harness hibernates first and passes only on an HTTP 503 with `error.code: CustodyMissing`. An older manager with no export route does not pass. A dry run cannot write live teardown evidence or call destroy.
- **Live:** wait for the #55 worker and manager and configured custody. The desk must be able to read the manager's returned receipt paths. The harness verifies the primary receipt and stops at `waiting on Hoover's OK`. It prints the permanent receipt path and keeps `attach-receipt.json` alongside the original intake and bundle. The desk verifies both copies and replays `packet_intake` with that JSON to attach the receipt. Hoover gives written OK; the owner lands the packet.
- **Teardown:** only after all that and explicit teardown authorization, set `CANARY_TEARDOWN_APPROVED=1` and run `pnpm exec node scripts/canary/run.ts --destroy <box>`. It reads the matching live run, requires a committed Muster packet with its current receipt, and rechecks primary and replica before submitting `landedHead`. The manager must acknowledge a verified replica. No discard option is available.

Keep the bundle at the recorded path through landing. On a timeout or refusal, do not launch another box to guess at an unknown result. Inspect the printed box ID in Mischief and, if intake ran, the printed packet ID in Muster. This is a direct box turn, not a `submitPlan` run: the harness's run ID is its box ID. `peon_status` tracks plan runs; `inspectPeon` is the worker capability for a box.

## Local checks

```sh
pnpm exec oxlint --tsconfig scripts/canary/tsconfig.json scripts/canary test/canary-receipt.test.ts
pnpm exec effect-tsrs diagnostics --project scripts/canary/tsconfig.json --strict
pnpm exec vitest run test/canary-receipt.test.ts
```
