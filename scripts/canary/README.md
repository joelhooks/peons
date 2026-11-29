# Canary E

Use the owning Muster desk. The harness calls Mischief's full-tools `full@1` template with Opus. It does not push or land.

## Phase 1: run the pinned canary

Set these in the desk environment, not in the repo:

| Setting | Purpose |
| --- | --- |
| `CANARY_TASK` | Absolute path to the approved task brief. |
| `CANARY_REPO` | Absolute path to the result lane's source checkout with the pin available locally. |
| `CANARY_LANE` | Result lane in the owning rift-merge project. Use the lane for the box's commit, not a second writer on the harness lane. |
| `CANARY_MUSTER_ROOT` | Absolute path to the installed Pi Muster package with its dependencies and `tsx`. |
| `CANARY_STATE` | Existing private local directory for evidence. Keep it off custody shares. |
| `CANARY_MIRROR` | Absolute path to the box host's authoritative bare mirror. |
| `CANARY_MIRROR_SSH` | Configured SSH alias when the mirror is remote. Leave it unset only if running on the mirror host. |
| `MISCHIEF_HOST`, `PEONS_IDENTITY_SECRET` | Worker origin and approved caller name. Normal Peons defaults apply. Inject that caller's identity as `CANARY_CALLER_IDENTITY` through `secrets_exec`; never pass the credential on argv. |

```sh
pnpm exec node scripts/canary/run.ts run
pnpm exec node scripts/canary/run.ts run --pin <40-hex-sha>
```

The default is the E pin `568e8867ce7cddd79456ad0ce213de8c6c1315b7`. The harness fetches the mirror and checks that the pin is an ancestor of the mirror's `refs/heads/main`. Main may advance without changing the pin. The owner bridge checks `MUSTER_PROJECT`, `PI_SESSION_ID`, and `HERDR_PANE_ID` against the project's desk row. Do not synthesize those settings from a worker session.

The run makes one spawn, waits for the prompt result, inspects the box, verifies the Git bundle, and calls the same `packetIntake` and `packetVerify` operations as the Pi tools. It prints the peon ID, bundle SHA-256, and packet ID. `not-reported` means inspect returned no replica state; it does not mean custody is off. The run never exports, writes to the NAS, lands or destroys. Keep the bundle at the recorded path through landing. `inspectPeon` tracks the box, not `peon_status` (this is not a plan run).

## Phase 2: custody, only with Hoover's written OK

Phase 2 is separate. Set `CANARY_TEARDOWN_APPROVED=1` only with explicit authorization. In the desk's environment, set `CANARY_ARCHIVE_PRIMARY` and `CANARY_ARCHIVE_REPLICA` to the deployed SMB roots, visible to the desk. The replica must be mounted read-only. If the mounts aren't visible, stop; a local empty directory is not proof of an empty replica. Set exactly one disposition: `--landed-head <sha>` must match the committed Muster landing; `--discard-workspace` explicitly gives up the workspace.

```sh
pnpm exec node scripts/canary/run.ts custody <peonId> --landed-head <sha>
pnpm exec node scripts/canary/run.ts custody <peonId> --final --landed-head <sha>
```

1. Without `--final`, custody is a dry run. It uses the worker's read-only `inspectPeon` and prints the replica directory listing. It never sends `destroyPeon`, even if the replica is empty. The worker has no export-only or dry-run destroy RPC. Ask the archive operator to stage the protected export and replicate it outside this harness before proceeding. The harness never calls the bridge directly.
2. Once both copies exist, `--final` requires one published replica archive. It checks the nonempty checksum manifest, both receipt hashes, and each listed file's SHA-256 and bytes on both copies. It runs `sha256sum --strict -c` in the replica and prints `hoover_receipt` before calling `destroyPeon` once. The request ID uses a `custody-final` namespace, separate from earlier versions' probe IDs. The expected response is HTTP 200 with a matching `exportReceipt` and `replicaState: "verified"`. An HTTP 422 `ReplicaPending` prints the raw refusal and exits nonzero.

Neither invocation retries. On timeout or any unexpected state, inspect the printed peon ID and reconcile custody before another invocation. Do not launch another box or try a different disposition to guess past a failure.

## Local checks

```sh
pnpm exec oxlint --tsconfig scripts/canary/tsconfig.json scripts/canary test/canary-*.test.ts
pnpm exec effect-tsrs diagnostics --project scripts/canary/tsconfig.json --strict
pnpm exec vitest run test/canary-*.test.ts
```
